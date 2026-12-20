import { DataSource, Repository } from 'typeorm';
import { StatsService } from './stats.service';
import {
  Discount,
  Ticket,
  TicketItem,
} from '../tickets/entities/ticket.entity';

describe('StatsService', () => {
  it('keeps spent and discount totals strictly separated by currency', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([
        { currency: 'ARS', total: '12500.50' },
        { currency: 'USD', total: '42.00' },
      ])
      .mockResolvedValueOnce([
        { currency: 'ARS', total: '150.00' },
        { currency: 'USD', total: '5.00' },
      ]);

    const service = new StatsService(
      {} as Repository<Ticket>,
      {} as Repository<TicketItem>,
      {} as Repository<Discount>,
      { query } as unknown as DataSource,
    );

    await expect(service.getTotalSpent('owner@example.com')).resolves.toEqual([
      { currency: 'ARS', total: 12500.5 },
      { currency: 'USD', total: 42 },
    ]);
    await expect(
      service.getTotalDiscount('owner@example.com'),
    ).resolves.toEqual([
      { currency: 'ARS', total: 150 },
      { currency: 'USD', total: 5 },
    ]);
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("GROUP BY COALESCE(NULLIF(currency, ''), 'ARS')"),
      ['owner@example.com'],
    );
  });
});
