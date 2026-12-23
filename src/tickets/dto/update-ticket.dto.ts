import type { TaxBreakdownLine } from '../../receipt-uploads/math-reconciler';

export interface ReviewedTicketItemInput {
  name: string;
  quantity: number;
  price: number;
  total: number;
}

export interface ReviewedDiscountInput {
  desc_name: string;
  desc_amount: number;
}

export interface MathOverrideInput {
  reason: string;
  note?: string | null;
  delta_accepted?: number;
}

export class UpdateTicketDto {
  supermarket?: string;
  address?: string;
  date?: string;
  payment_method?: string;
  tax_id?: string;
  currency?: string;
  category?: string;
  total_amount?: number;
  taxes?: number;
  perceptions?: number;
  tax_lines?: TaxBreakdownLine[];
  math_override?: MathOverrideInput | null;
  review_status?: 'verified' | 'needs_review';
  review_decisions?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
  learn_vendor_rule?: boolean;
  ticket_items?: ReviewedTicketItemInput[];
  discounts?: ReviewedDiscountInput[];
}
