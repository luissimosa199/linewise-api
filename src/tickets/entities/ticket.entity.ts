import {
  BeforeInsert,
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Relation,
  UpdateDateColumn,
} from 'typeorm';
import { v4 as uuidv4 } from 'uuid';

@Entity('ticket_items')
export class TicketItem {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  name: string;

  @Column({ type: 'numeric', precision: 10, scale: 3 })
  quantity: number;

  @Column({ type: 'numeric', precision: 10, scale: 2 })
  price: number;

  @Column({ type: 'numeric', precision: 10, scale: 2 })
  total: number;

  @Column({ type: 'uuid' })
  ticket_id: string;

  @ManyToOne(() => Ticket, (ticket) => ticket.ticket_items)
  @JoinColumn({ name: 'ticket_id' })
  ticket: Relation<Ticket>;
}

// revisar
@Entity('discounts')
export class Discount {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  desc_name: string;

  @Column({ type: 'numeric', precision: 10, scale: 2 })
  desc_amount: number;

  @Column({ type: 'uuid' })
  ticket_id: string;

  @ManyToOne(() => Ticket, (ticket) => ticket.discount)
  @JoinColumn({ name: 'ticket_id' })
  ticket: Relation<Ticket>;
}

@Entity('tickets')
export class Ticket {
  @PrimaryColumn('uuid')
  id: string;

  @Column()
  logo_link: string;

  @Column({ type: 'numeric', precision: 10, scale: 2 })
  total_amount: number;

  @OneToMany(() => TicketItem, (ticketItem) => ticketItem.ticket)
  ticket_items: Relation<TicketItem[]>;

  @OneToMany(() => Discount, (discount) => discount.ticket)
  @JoinColumn({ name: 'id' })
  discount: Relation<Discount>;

  @Column()
  address: string;

  @Column()
  date: string;

  @Column()
  payment_method: string;

  @Column()
  og_ticket_url: string;

  @Column()
  supermarket: string;

  @Column({ type: 'varchar', length: 8, default: 'ARS' })
  currency: string;

  @Column({ type: 'varchar', length: 64, default: '' })
  tax_id: string;

  @Column({ type: 'varchar', length: 128, default: '' })
  category: string;

  @Column({ type: 'numeric', precision: 10, scale: 2, default: 0 })
  taxes: number;

  @Column({ type: 'numeric', precision: 10, scale: 2, default: 0 })
  perceptions: number;

  @Column({ type: 'varchar', length: 32, default: 'needs_review' })
  review_status: string;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  review_decisions: Record<string, unknown>;

  @Column({ type: 'jsonb', default: () => "'{}'::jsonb" })
  provenance: Record<string, unknown>;

  @Column({ type: 'uuid', nullable: true })
  receipt_upload_id: string | null;

  @Column({ type: 'int', default: 1 })
  revision: number;

  @Column({ type: 'varchar', length: 64, nullable: true })
  last_idempotency_key: string | null;

  // Hidden from API responses; still usable in WHERE filters.
  @Column({ select: false })
  user_email?: string;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @BeforeInsert()
  generateId() {
    this.id = uuidv4();
  }
}
