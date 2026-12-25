/**
 * Portable In-App Support & Feedback Hub — Express Router
 * Mounts user/public endpoints under /v1/support/* and admin triage under /v1/admin/support/*.
 */

import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { getSession } from '../auth/session-store';
import { extractSessionToken } from '../auth/middleware';
import type { Session } from '../auth/types';
import {
  addTicketMessage,
  adminListTickets,
  adminUpdateFeedbackStatus,
  adminUpdateTicket,
  constantTimeTokenEqual,
  createFeedbackPost,
  createSupportTicket,
  getTicketWithMessages,
  listFeedbackPosts,
  listTicketsForUser,
  toggleFeedbackVote,
  VALID_CATEGORIES,
  VALID_FEEDBACK_STATUSES,
  VALID_TICKET_PRIORITIES,
  VALID_TICKET_STATUSES,
  validateAttachmentData,
} from './service';
import type { FeedbackStatus, SupportCategory, SupportTicketPriority, SupportTicketStatus } from './types';

function tryOptionalSession(req: Request): Session | null {
  const token = extractSessionToken(req);
  if (!token) return null;
  const sessionId = token.startsWith('ppsg_') ? token.slice(5) : token;
  return getSession(sessionId);
}

function requireSupportAdmin(req: Request, res: Response, next: NextFunction): void {
  const configured = (process.env['SUPPORT_ADMIN_TOKEN'] ?? '').trim();
  if (!configured) {
    res.status(503).json({
      error: {
        code: 'SUPPORT_ADMIN_UNCONFIGURED',
        message: 'SUPPORT_ADMIN_TOKEN is not configured; admin support triage fails closed.',
      },
    });
    return;
  }
  const authHeader = req.headers.authorization ?? '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const headerToken = typeof req.headers['x-support-admin-token'] === 'string'
    ? req.headers['x-support-admin-token'].trim()
    : '';
  const supplied = bearer || headerToken;
  if (!supplied) {
    res.status(401).json({
      error: { code: 'UNAUTHORIZED', message: 'Missing support admin token' },
    });
    return;
  }
  if (!constantTimeTokenEqual(supplied, configured)) {
    res.status(403).json({
      error: { code: 'FORBIDDEN', message: 'Invalid support admin token' },
    });
    return;
  }
  next();
}

const createTicketSchema = z.object({
  app: z.string().trim().min(1).max(40).optional(),
  category: z.enum(VALID_CATEGORIES as [SupportCategory, ...SupportCategory[]]),
  subject: z.string().trim().min(3).max(160),
  body: z.string().trim().min(5).max(4000),
  linkedChargeId: z.string().trim().max(80).nullable().optional(),
  context: z.record(z.unknown()).nullable().optional(),
  attachmentData: z.string().nullable().optional(),
});

const replySchema = z.object({
  body: z.string().trim().min(1).max(4000),
  attachmentData: z.string().nullable().optional(),
});

const createFeedbackSchema = z.object({
  app: z.string().trim().min(1).max(40).optional(),
  title: z.string().trim().min(3).max(140),
  description: z.string().trim().min(5).max(1500),
  voterKey: z.string().trim().min(1).max(120).optional(),
});

const voteSchema = z.object({
  voterKey: z.string().trim().min(1).max(120).optional(),
});

const adminPatchTicketSchema = z.object({
  status: z.enum(VALID_TICKET_STATUSES as [SupportTicketStatus, ...SupportTicketStatus[]]).optional(),
  priority: z.enum(VALID_TICKET_PRIORITIES as [SupportTicketPriority, ...SupportTicketPriority[]]).optional(),
});

const adminPatchFeedbackSchema = z.object({
  status: z.enum(VALID_FEEDBACK_STATUSES as [FeedbackStatus, ...FeedbackStatus[]]),
});

/** Owned tickets (merchant_id or pi_uid set) require a session matching the owner; anonymous tickets are accessible by id. */
export function ticketAccessDenied(
  ticket: { merchant_id: string | null; pi_uid: string | null },
  session: { merchantId: string | null; piUid: string | null } | null,
): boolean {
  const isOwned = Boolean(ticket.merchant_id || ticket.pi_uid);
  const matchesOwner = Boolean(
    session &&
      ((ticket.merchant_id && ticket.merchant_id === session.merchantId) ||
        (ticket.pi_uid && ticket.pi_uid === session.piUid)),
  );
  return isOwned && !matchesOwner;
}

export const supportRouter = Router();

// ── User / Public Support Endpoints ──────────────────────────────────────────

supportRouter.post('/v1/support/tickets', (req: Request, res: Response) => {
  const parsed = createTicketSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid ticket payload' },
    });
    return;
  }
  const att = validateAttachmentData(parsed.data.attachmentData);
  if (!att.ok) {
    res.status(400).json({ error: { code: 'INVALID_ATTACHMENT', message: att.error } });
    return;
  }
  const session = tryOptionalSession(req);
  const result = createSupportTicket({
    app: parsed.data.app ?? 'pegpay',
    merchantId: session?.merchantId ?? null,
    piUid: session?.piUid ?? null,
    piUsername: session?.piUsername ?? null,
    category: parsed.data.category,
    subject: parsed.data.subject,
    body: parsed.data.body,
    linkedChargeId: parsed.data.linkedChargeId ?? null,
    context: (parsed.data.context as Record<string, unknown> | null) ?? null,
    attachmentData: att.value,
  });
  res.status(201).json(result);
});

supportRouter.get('/v1/support/tickets', (req: Request, res: Response) => {
  const session = tryOptionalSession(req);
  const app = typeof req.query['app'] === 'string' ? req.query['app'] : 'pegpay';
  const idsParam = typeof req.query['ids'] === 'string' ? req.query['ids'] : '';
  const ticketIds = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const tickets = listTicketsForUser({
    app,
    merchantId: session?.merchantId ?? null,
    piUid: session?.piUid ?? null,
    ticketIds,
  });
  res.json({ tickets });
});

supportRouter.get('/v1/support/tickets/:id', (req: Request, res: Response) => {
  const session = tryOptionalSession(req);
  const found = getTicketWithMessages(req.params['id']);
  if (!found) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Ticket not found' } });
    return;
  }
  if (ticketAccessDenied(found.ticket, session)) {
    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Not authorized to view this ticket' } });
    return;
  }
  res.json(found);
});

supportRouter.post('/v1/support/tickets/:id/messages', (req: Request, res: Response) => {
  const parsed = replySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid reply' },
    });
    return;
  }
  const att = validateAttachmentData(parsed.data.attachmentData);
  if (!att.ok) {
    res.status(400).json({ error: { code: 'INVALID_ATTACHMENT', message: att.error } });
    return;
  }
  const session = tryOptionalSession(req);
  const existing = getTicketWithMessages(req.params['id']);
  if (!existing) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Ticket not found' } });
    return;
  }
  if (ticketAccessDenied(existing.ticket, session)) {
    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Not authorized to reply to this ticket' } });
    return;
  }
  const message = addTicketMessage({
    ticketId: req.params['id'],
    authorRole: 'user',
    body: parsed.data.body,
    attachmentData: att.value,
  });
  res.status(201).json({ message });
});

supportRouter.get('/v1/support/feedback', (req: Request, res: Response) => {
  const session = tryOptionalSession(req);
  const app = typeof req.query['app'] === 'string' ? req.query['app'] : 'pegpay';
  const queryVoter = typeof req.query['voterKey'] === 'string' ? req.query['voterKey'].trim() : '';
  const voterKey = session?.piUid ? `pi:${session.piUid}` : queryVoter || null;
  const posts = listFeedbackPosts(app, voterKey);
  res.json({ posts });
});

supportRouter.post('/v1/support/feedback', (req: Request, res: Response) => {
  const parsed = createFeedbackSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid feedback payload' },
    });
    return;
  }
  const session = tryOptionalSession(req);
  const voterKey = session?.piUid ? `pi:${session.piUid}` : parsed.data.voterKey ?? null;
  const post = createFeedbackPost({
    app: parsed.data.app ?? 'pegpay',
    title: parsed.data.title,
    description: parsed.data.description,
    createdBy: session?.piUsername ?? null,
    voterKey,
  });
  res.status(201).json({ post });
});

supportRouter.post('/v1/support/feedback/:id/vote', (req: Request, res: Response) => {
  const parsed = voteSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Invalid vote payload' } });
    return;
  }
  const session = tryOptionalSession(req);
  const voterKey = session?.piUid
    ? `pi:${session.piUid}`
    : parsed.data.voterKey?.trim() || '';
  if (!voterKey) {
    res.status(400).json({ error: { code: 'VOTER_KEY_REQUIRED', message: 'Sign in or supply voterKey to vote' } });
    return;
  }
  const result = toggleFeedbackVote(req.params['id'], voterKey);
  if (!result) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Feedback post not found' } });
    return;
  }
  res.json(result);
});

// ── Admin / Triage Support Endpoints (Protected by SUPPORT_ADMIN_TOKEN) ──────

supportRouter.get('/v1/admin/support/tickets', requireSupportAdmin, (req: Request, res: Response) => {
  const app = typeof req.query['app'] === 'string' && req.query['app'].trim() ? req.query['app'].trim() : undefined;
  const status = typeof req.query['status'] === 'string' && req.query['status'].trim() ? req.query['status'].trim() : undefined;
  const tickets = adminListTickets({ app, status });
  res.json({ tickets });
});

supportRouter.post('/v1/admin/support/tickets/:id/reply', requireSupportAdmin, (req: Request, res: Response) => {
  const parsed = replySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid reply' },
    });
    return;
  }
  const message = addTicketMessage({
    ticketId: req.params['id'],
    authorRole: 'team',
    body: parsed.data.body,
  });
  if (!message) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Ticket not found' } });
    return;
  }
  const updated = getTicketWithMessages(req.params['id']);
  res.status(201).json({ message, ticket: updated?.ticket });
});

supportRouter.patch('/v1/admin/support/tickets/:id', requireSupportAdmin, (req: Request, res: Response) => {
  const parsed = adminPatchTicketSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Invalid status or priority' } });
    return;
  }
  const ticket = adminUpdateTicket(req.params['id'], parsed.data);
  if (!ticket) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Ticket not found' } });
    return;
  }
  res.json({ ticket });
});

supportRouter.patch('/v1/admin/support/feedback/:id', requireSupportAdmin, (req: Request, res: Response) => {
  const parsed = adminPatchFeedbackSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Invalid feedback status' } });
    return;
  }
  const post = adminUpdateFeedbackStatus(req.params['id'], parsed.data.status);
  if (!post) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Feedback post not found' } });
    return;
  }
  res.json({ post });
});
