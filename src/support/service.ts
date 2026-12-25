/**
 * Portable In-App Support & Feedback Hub — Core Service (SQLite / Express)
 */

import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import type {
  FeedbackPost,
  FeedbackStatus,
  SupportCategory,
  SupportContext,
  SupportTicket,
  SupportTicketPriority,
  SupportTicketStatus,
  TicketMessage,
} from './types';
import { ALLOWED_ATTACHMENT_MIMES, MAX_ATTACHMENT_BYTES } from './types';

export const VALID_CATEGORIES: readonly SupportCategory[] = [
  'payment_issue',
  'bug_report',
  'feature_request',
  'account_api_help',
];

export const VALID_TICKET_STATUSES: readonly SupportTicketStatus[] = ['open', 'in_review', 'resolved'];
export const VALID_TICKET_PRIORITIES: readonly SupportTicketPriority[] = ['low', 'normal', 'high', 'urgent'];
export const VALID_FEEDBACK_STATUSES: readonly FeedbackStatus[] = ['planned', 'building', 'live'];

export function validateAttachmentData(raw: string | null | undefined): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw == null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'Attachment must be a base64 data URL string' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const match = trimmed.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    return { ok: false, error: `Attachment must be a base64 data URL (${ALLOWED_ATTACHMENT_MIMES.join(', ')})` };
  }
  const b64 = match[2].replace(/\s+/g, '');
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (approxBytes > MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: `Screenshot attachment exceeds 250KB limit (${Math.round(approxBytes / 1024)}KB)` };
  }
  return { ok: true, value: `data:${match[1]};base64,${b64}` };
}

export function constantTimeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function notifySupportWebhook(ticket: SupportTicket): Promise<void> {
  const url = (process.env['SUPPORT_ALERT_WEBHOOK_URL'] ?? '').trim();
  if (!url || process.env['NODE_ENV'] === 'test') return;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `[${ticket.app.toUpperCase()} Support · ${ticket.category}] ${ticket.subject} (Ticket ${ticket.id})`,
        ticket: {
          id: ticket.id,
          app: ticket.app,
          category: ticket.category,
          subject: ticket.subject,
          priority: ticket.priority,
          linkedChargeId: ticket.linked_charge_id,
          piUsername: ticket.pi_username,
        },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
  } catch {
    // Non-blocking alert ping — never fail ticket creation
  }
}

export interface CreateTicketParams {
  app?: string;
  merchantId?: string | null;
  piUid?: string | null;
  piUsername?: string | null;
  category: SupportCategory;
  subject: string;
  body: string;
  linkedChargeId?: string | null;
  context?: SupportContext | null;
  attachmentData?: string | null;
  priority?: SupportTicketPriority;
}

export function createSupportTicket(params: CreateTicketParams): { ticket: SupportTicket; initialMessage: TicketMessage } {
  const db = getDb();
  const id = `tkt_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
  const msgId = `tmsg_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
  const now = nowMs();
  const app = (params.app ?? 'pegpay').trim().toLowerCase().slice(0, 40) || 'pegpay';
  const subject = params.subject.trim().slice(0, 160);
  const body = params.body.trim().slice(0, 4000);
  const linkedChargeId = params.linkedChargeId?.trim().slice(0, 80) || null;
  const priority: SupportTicketPriority =
    params.priority && VALID_TICKET_PRIORITIES.includes(params.priority)
      ? params.priority
      : params.category === 'payment_issue'
        ? 'high'
        : 'normal';
  const contextJson = params.context ? JSON.stringify(params.context).slice(0, 4000) : null;

  db.prepare(
    `INSERT INTO support_tickets
       (id, app, merchant_id, pi_uid, pi_username, category, subject, body, linked_charge_id, context_json, status, priority, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
  ).run(
    id,
    app,
    params.merchantId ?? null,
    params.piUid ?? null,
    params.piUsername ?? null,
    params.category,
    subject,
    body,
    linkedChargeId,
    contextJson,
    priority,
    now,
    now,
  );

  db.prepare(
    `INSERT INTO ticket_messages (id, ticket_id, author_role, body, attachment_data, created_at)
     VALUES (?, ?, 'user', ?, ?, ?)`,
  ).run(msgId, id, body, params.attachmentData ?? null, now);

  const ticket = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(id) as SupportTicket;
  const initialMessage = db.prepare('SELECT * FROM ticket_messages WHERE id = ?').get(msgId) as TicketMessage;
  void notifySupportWebhook(ticket);
  return { ticket, initialMessage };
}

export function listTicketsForUser(opts: {
  app?: string;
  merchantId?: string | null;
  piUid?: string | null;
  ticketIds?: string[];
}): SupportTicket[] {
  const db = getDb();
  const app = (opts.app ?? 'pegpay').trim().toLowerCase();
  const ids = (opts.ticketIds ?? []).slice(0, 20);
  const placeholders = ids.map(() => '?').join(',');
  if (opts.merchantId || opts.piUid) {
    // Authenticated: tickets owned by this session, plus anonymous tickets explicitly requested by id.
    const owned = db
      .prepare(
        `SELECT * FROM support_tickets
          WHERE app = ? AND ((merchant_id IS NOT NULL AND merchant_id = ?) OR (pi_uid IS NOT NULL AND pi_uid = ?))
          ORDER BY updated_at DESC
          LIMIT 50`,
      )
      .all(app, opts.merchantId ?? '__none__', opts.piUid ?? '__none__') as SupportTicket[];
    if (ids.length === 0) return owned;
    const anon = db
      .prepare(
        `SELECT * FROM support_tickets
          WHERE app = ? AND id IN (${placeholders}) AND merchant_id IS NULL AND pi_uid IS NULL`,
      )
      .all(app, ...ids) as SupportTicket[];
    const seen = new Set(owned.map((t) => t.id));
    return [...owned, ...anon.filter((t) => !seen.has(t.id))].sort((a, b) => b.updated_at - a.updated_at);
  }
  if (ids.length > 0) {
    // Unauthenticated: ?ids= lookups are restricted strictly to anonymous tickets.
    return db
      .prepare(
        `SELECT * FROM support_tickets
          WHERE app = ? AND id IN (${placeholders}) AND merchant_id IS NULL AND pi_uid IS NULL
          ORDER BY updated_at DESC`,
      )
      .all(app, ...ids) as SupportTicket[];
  }
  return [];
}

export function getTicketWithMessages(ticketId: string): { ticket: SupportTicket; messages: TicketMessage[] } | null {
  const db = getDb();
  const ticket = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(ticketId) as SupportTicket | undefined;
  if (!ticket) return null;
  const messages = db
    .prepare('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY created_at ASC')
    .all(ticketId) as TicketMessage[];
  return { ticket, messages };
}

export function addTicketMessage(params: {
  ticketId: string;
  authorRole: 'user' | 'team';
  body: string;
  attachmentData?: string | null;
}): TicketMessage | null {
  const db = getDb();
  const ticket = db.prepare('SELECT id, status FROM support_tickets WHERE id = ?').get(params.ticketId) as
    | { id: string; status: string }
    | undefined;
  if (!ticket) return null;
  const msgId = `tmsg_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
  const now = nowMs();
  db.prepare(
    `INSERT INTO ticket_messages (id, ticket_id, author_role, body, attachment_data, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(msgId, params.ticketId, params.authorRole, params.body.trim().slice(0, 4000), params.attachmentData ?? null, now);

  // If team replies to an open ticket, move it to in_review automatically
  const nextStatus = params.authorRole === 'team' && ticket.status === 'open' ? 'in_review' : ticket.status;
  db.prepare('UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?').run(nextStatus, now, params.ticketId);
  return db.prepare('SELECT * FROM ticket_messages WHERE id = ?').get(msgId) as TicketMessage;
}

export function adminListTickets(filters: { app?: string; status?: string; limit?: number }): SupportTicket[] {
  const db = getDb();
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (filters.app) {
    clauses.push('app = ?');
    args.push(filters.app.trim().toLowerCase());
  }
  if (filters.status && VALID_TICKET_STATUSES.includes(filters.status as SupportTicketStatus)) {
    clauses.push('status = ?');
    args.push(filters.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(200, Math.max(1, filters.limit ?? 100));
  return db
    .prepare(`SELECT * FROM support_tickets ${where} ORDER BY updated_at DESC LIMIT ?`)
    .all(...args, limit) as SupportTicket[];
}

export function adminUpdateTicket(
  ticketId: string,
  patch: { status?: SupportTicketStatus; priority?: SupportTicketPriority },
): SupportTicket | null {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(ticketId) as SupportTicket | undefined;
  if (!existing) return null;
  const nextStatus = patch.status ?? existing.status;
  const nextPriority = patch.priority ?? existing.priority;
  db.prepare('UPDATE support_tickets SET status = ?, priority = ?, updated_at = ? WHERE id = ?').run(
    nextStatus,
    nextPriority,
    nowMs(),
    ticketId,
  );
  return db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(ticketId) as SupportTicket;
}

export function listFeedbackPosts(app = 'pegpay', voterKey?: string | null): FeedbackPost[] {
  const db = getDb();
  const cleanApp = app.trim().toLowerCase() || 'pegpay';
  const rows = db
    .prepare(
      `SELECT fp.*,
              (SELECT COUNT(*) FROM feedback_votes fv WHERE fv.post_id = fp.id) AS vote_count,
              CASE WHEN ? IS NOT NULL AND EXISTS (
                SELECT 1 FROM feedback_votes fv2 WHERE fv2.post_id = fp.id AND fv2.voter_key = ?
              ) THEN 1 ELSE 0 END AS voted
         FROM feedback_posts fp
        WHERE fp.app = ?
        ORDER BY vote_count DESC, fp.created_at DESC
        LIMIT 60`,
    )
    .all(voterKey ?? null, voterKey ?? null, cleanApp) as Array<Omit<FeedbackPost, 'voted'> & { voted: number }>;
  return rows.map((r) => ({ ...r, vote_count: Number(r.vote_count ?? 0), voted: r.voted === 1 }));
}

export function createFeedbackPost(params: {
  app?: string;
  title: string;
  description: string;
  createdBy?: string | null;
  voterKey?: string | null;
}): FeedbackPost {
  const db = getDb();
  const id = `fb_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
  const app = (params.app ?? 'pegpay').trim().toLowerCase().slice(0, 40) || 'pegpay';
  const now = nowMs();
  db.prepare(
    `INSERT INTO feedback_posts (id, app, title, description, status, created_by, created_at)
     VALUES (?, ?, ?, ?, 'planned', ?, ?)`,
  ).run(id, app, params.title.trim().slice(0, 140), params.description.trim().slice(0, 1500), params.createdBy ?? null, now);

  if (params.voterKey) {
    db.prepare('INSERT OR IGNORE INTO feedback_votes (post_id, voter_key, created_at) VALUES (?, ?, ?)').run(
      id,
      params.voterKey,
      now,
    );
  }
  const posts = listFeedbackPosts(app, params.voterKey ?? null);
  return posts.find((p) => p.id === id)!;
}

export function toggleFeedbackVote(postId: string, voterKey: string): { post: FeedbackPost; voted: boolean } | null {
  const db = getDb();
  const post = db.prepare('SELECT id, app FROM feedback_posts WHERE id = ?').get(postId) as
    | { id: string; app: string }
    | undefined;
  if (!post) return null;
  const existing = db
    .prepare('SELECT 1 FROM feedback_votes WHERE post_id = ? AND voter_key = ?')
    .get(postId, voterKey);
  let voted: boolean;
  if (existing) {
    db.prepare('DELETE FROM feedback_votes WHERE post_id = ? AND voter_key = ?').run(postId, voterKey);
    voted = false;
  } else {
    db.prepare('INSERT OR IGNORE INTO feedback_votes (post_id, voter_key, created_at) VALUES (?, ?, ?)').run(
      postId,
      voterKey,
      nowMs(),
    );
    voted = true;
  }
  const updated = listFeedbackPosts(post.app, voterKey).find((p) => p.id === postId)!;
  return { post: updated, voted };
}

export function adminUpdateFeedbackStatus(postId: string, status: FeedbackStatus): FeedbackPost | null {
  const db = getDb();
  const existing = db.prepare('SELECT id, app FROM feedback_posts WHERE id = ?').get(postId) as
    | { id: string; app: string }
    | undefined;
  if (!existing) return null;
  db.prepare('UPDATE feedback_posts SET status = ? WHERE id = ?').run(status, postId);
  return listFeedbackPosts(existing.app, null).find((p) => p.id === postId) ?? null;
}
