import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { TicketsController } from './tickets.controller';
import { TicketsService } from './tickets.service';
import { Ticket } from './entities/ticket.entity';
import { parsedData } from './mocks/parsedData';

describe('TicketsController', () => {
  let controller: TicketsController;
  let service: {
    findAll: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
    remove: jest.Mock;
  };

  beforeEach(async () => {
    service = {
      findAll: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TicketsController],
      providers: [
        {
          provide: TicketsService,
          useValue: service,
        },
        {
          provide: getRepositoryToken(Ticket),
          useValue: {},
        },
      ],
    }).compile();

    controller = module.get<TicketsController>(TicketsController);
  });

  const mockedTicket = {
    ...parsedData,
    id: 'c755548e-c622-4f09-8446-80af4a4cdf54',
    currency: 'ARS',
    created_at: new Date(),
    updated_at: new Date(),
  };

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('should find all tickets for a user', async () => {
    const tickets = [mockedTicket, mockedTicket];
    service.findAll.mockResolvedValue({
      tickets,
      total: tickets.length,
      page: 1,
      limit: 10,
    });

    const result = await controller.findAll({
      user: { username: 'test@example.com' },
      query: {},
    });

    expect(result).toEqual({
      tickets,
      total: 2,
      page: 1,
      limit: 10,
    });
  });

  it('should forward filter, sort, and clamped limit query params to findAll', async () => {
    service.findAll.mockResolvedValue({
      tickets: [],
      total: 0,
      page: 2,
      limit: 100,
      hasNextPage: false,
    });

    await controller.findAll({
      user: { username: 'test@example.com' },
      query: {
        page: '2',
        limit: '250',
        q: 'cafe',
        status: 'needs_review',
        source: 'photo',
        currency: 'ARS',
        sort: 'date_asc',
      },
    });

    expect(service.findAll).toHaveBeenCalledWith('test@example.com', 2, 100, {
      q: 'cafe',
      status: 'needs_review',
      source: 'photo',
      currency: 'ARS',
      sort: 'date_asc',
    });
  });

  it('should find one ticket for a user', async () => {
    const username = 'luissimosaarg@gmail.com';
    const id = 'c755548e-c622-4f09-8446-80af4a4cdf54';
    service.findOne.mockResolvedValue(mockedTicket);

    expect(await controller.findOne({ user: { username } }, id)).toEqual(
      mockedTicket,
    );
  });

  it('should return null when no ticket is found', async () => {
    service.findOne.mockResolvedValue(null);
    expect(
      await controller.findOne(
        { user: { username: 'luissimosaarg@gmail.com' } },
        'missing',
      ),
    ).toBeNull();
  });

  it('should update a ticket with idempotency key', async () => {
    const username = 'luissimosaarg@gmail.com';
    const id = 'c755548e-c622-4f09-8446-80af4a4cdf54';
    const dto = { supermarket: 'COTO', currency: 'USD', category: 'Groceries' };
    service.update.mockResolvedValue({ ...mockedTicket, ...dto });

    const result = await controller.update(
      { user: { username } },
      id,
      dto,
      'idem-123',
    );
    expect(service.update).toHaveBeenCalledWith(id, username, dto, 'idem-123');
    expect(result).toMatchObject(dto);
  });

  it('should remove a ticket for a user', async () => {
    const username = 'luissimosaarg@gmail.com';
    const id = 'someObjectId';
    service.remove.mockResolvedValue(mockedTicket);
    expect(await controller.remove({ user: { username } }, id)).toEqual(
      mockedTicket,
    );
  });

  it('should throw NotFoundException when removing a missing ticket', async () => {
    service.remove.mockRejectedValue(new NotFoundException());
    await expect(
      controller.remove({ user: { username: 'a@b.com' } }, 'missing'),
    ).rejects.toThrow(NotFoundException);
  });
});
