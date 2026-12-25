/**
 * Portable In-App Support & Feedback Hub — Types
 * Reusable across DevWright Labs apps (PegPay, BazaarNet, BazaarWork, PLU-Lumina, Cherri Hosting)
 * via the `app` discriminator column.
 */

export type SupportCategory =
  | 'payment_issue'
  | 'bug_report'
  | 'feature_request'
  | 'account_api_help';

export type SupportTicketStatus = 'open' | 'in_review' | 'resolved';
export type SupportTicketPriority = 'low' | 'normal' | 'high' | 'urgent';
export type FeedbackStatus = 'planned' | 'building' | 'live';

export interface SupportContext {
  app?: string;
  version?: string;
  route?: string;
  tab?: string;
  piUsername?: string | null;
  viewport?: string;
  mode?: 'test' | 'live';
  errorCode?: string;
  userAgent?: string;
}

export interface SupportTicket {
  id: string;
  app: string;
  merchant_id: string | null;
  pi_uid: string | null;
  pi_username: string | null;
  category: SupportCategory;
  subject: string;
  body: string;
  linked_charge_id: string | null;
  context_json: string | null;
  status: SupportTicketStatus;
  priority: SupportTicketPriority;
  created_at: number;
  updated_at: number;
}

export interface TicketMessage {
  id: string;
  ticket_id: string;
  author_role: 'user' | 'team';
  body: string;
  attachment_data: string | null;
  created_at: number;
}

export interface FeedbackPost {
  id: string;
  app: string;
  title: string;
  description: string;
  status: FeedbackStatus;
  created_by: string | null;
  created_at: number;
  vote_count: number;
  voted?: boolean;
}

export const MAX_ATTACHMENT_BYTES = 250 * 1024; // 250KB base64 image limit
export const ALLOWED_ATTACHMENT_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
