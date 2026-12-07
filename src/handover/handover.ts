import type { Operator } from "../kernel/access.js";
import type {
  Handover, HandoverDecision, HandoverHold, HandoverItem, HandoverItemCategory,
  HandoverStatus, HandoverStep, State, Ticket,
} from "../kernel/state.js";
import {
  blocked, forbidden, get, id, integer, invalid, MINUTE, object, text, within,
  type Input,
} from "../kernel/validation.js";
import { screening, screenById } from "../program/calendar.js";
import { effectiveHold } from "../booking/inventory.js";
import { refundOrder } from "../booking/orders.js";

/** 转交提前量：距开映不足 30 分钟的票视为快开场，留给原代表仍可入场 */
export const HANDOVER_LEAD_MINUTES = 30;
const LEAD_MS = HANDOVER_LEAD_MINUTES * MINUTE;

export interface PassQuota {
  quota: number;
  used: number;
  promised: number;
  remaining: number;
  admitted: number;
}

export interface LedgerLine {
  no: number; site: string; session: string; order: string;
  kind: "payment" | "refund"; amount: number; sponsor: number; at: number; statement: string | null;
}

export interface HandoverOverview {
  quota: PassQuota;
  admitted: HandoverItem[];
  protected: HandoverItem[];
  transferable: HandoverItem[];
  ineligible: HandoverItem[];
  pendingPayment: HandoverHold[];
}

export type HandoverView = Handover & {
  stage: HandoverStatus;
  quota: PassQuota;
  items: HandoverItem[];
  overview: HandoverOverview;
  ledger: LedgerLine[];
  admitted: HandoverItem[];
  protected: HandoverItem[];
  transferable: HandoverItem[];
  ineligible: HandoverItem[];
  pendingPayment: HandoverHold[];
};

interface DecisionOverride { target: string; decision: HandoverDecision; note: string | null }

/* ---------------- 输入容错：同一业务字段接受常见别名 ---------------- */

function pick(body: Input, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (body[key] !== undefined && body[key] !== null) {
      return body[key];
    }
  }
  return undefined;
}

function requiredId(body: Input, keys: readonly string[], label: string): string {
  return id(pick(body, keys), label);
}

function optionalId(body: Input, keys: readonly string[]): string | undefined {
  const value = pick(body, keys);
  return value === undefined ? undefined : id(value, "编号");
}

function parseLead(body: Input): number {
  return integer(pick(body, ["leadMinutes", "lead", "leadMinute", "advanceMinutes"] as const)
    ?? HANDOVER_LEAD_MINUTES, "转交提前分钟", 1, 240);
}

function normalizeDecision(value: unknown): HandoverDecision {
  const raw = typeof value === "string" ? value.trim() : "";
  const table: Record<string, HandoverDecision> = {
    transfer: "transfer", transferred: "transfer", handover: "transfer",
    "转交": "transfer", "转移": "transfer", "交接": "transfer", "转给新代表": "transfer",
    keep: "keep", retained: "keep", "保留": "keep", "留原代表": "keep",
    "留在原代表": "keep", "继续保留": "keep",
    refund: "refund", refunded: "refund", "退票": "refund", "退款": "refund",
    "退出": "refund", "退掉": "refund",
  };
  const hit = table[raw] ?? table[raw.toLowerCase()];
  if (!hit) {
    invalidDecision();
  }
  return hit;
}

function invalidDecision(): never {
  blocked("bad_decision", "每项决定须为 transfer（转交）、keep（保留原代表）或 refund（退票）");
}

function parseDecisionInput(raw: unknown): DecisionOverride[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  const rows: Array<{ target: unknown; decision: unknown; note: unknown }> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === "string") {
        rows.push({ target: entry, decision: "transfer", note: null });
      } else if (entry !== null && typeof entry === "object") {
        const d = object(entry);
        rows.push({
          target: pick(d, ["target", "ticket", "item", "key", "ticketId", "session", "sessionId"]),
          decision: pick(d, ["decision", "action", "choice", "mode"]),
          note: pick(d, ["note", "reason"]),
        });
      } else {
        invalidDecision();
      }
    }
  } else if (typeof raw === "object") {
    for (const [target, decision] of Object.entries(raw as Record<string, unknown>)) {
      rows.push({ target, decision, note: null });
    }
  } else {
    invalidDecision();
  }
  return rows.map(row => ({
    target: id(row.target, "交接票或场次"),
    decision: normalizeDecision(row.decision),
    note: row.note === undefined || row.note === null ? null : text(row.note, "处理说明", 200),
  }));
}

/* ---------------- 额度与计划 ---------------- */

export function passQuota(s: State, passId: string, at: number): PassQuota {
  const pass = get(s.passes, row => row.id === passId, "行业通证");
  const promised = s.holds.filter(row => row.pass === pass.id && effectiveHold(row, at)).length;
  const admitted = s.tickets.filter(ticket => {
    const order = s.orders.find(row => row.id === ticket.order);
    return order?.pass === pass.id && ticket.status === "scanned";
  }).length;
  return {
    quota: pass.quota,
    used: pass.used,
    promised,
    remaining: pass.quota - pass.used - promised,
    admitted,
  };
}

function holdView(row: State["holds"][number]): HandoverHold {
  return {
    id: row.id, session: row.session, customer: row.customer, quantity: row.quantity,
    at: row.at, expires: row.expires, status: row.status, unitPrice: row.unitPrice,
  };
}

function buildItem(
  s: State, passId: string, orderId: string, ticket: Ticket,
  toId: string, at: number, leadMs: number, addedAtEffect = false,
): HandoverItem {
  const order = get(s.orders, row => row.id === orderId, "订单");
  const show = screening(s, ticket.session);
  const to = get(s.customers, row => row.id === toId, "新代表");
  const from = ticket.attendee || order.customer;
  const entries = s.entries.filter(row => row.order === order.id);
  const paymentEntry = entries.find(row => row.kind === "payment")?.no ?? null;
  const refundEntry = entries.filter(row => row.kind === "refund").at(-1)?.no ?? null;
  const base: HandoverItem = {
    key: ticket.id, session: show.id, order: order.id, ticket: ticket.id, seat: ticket.seat,
    category: "transferable", reason: "", from, to: to.id, decision: "keep", status: "planned",
    eligible: false, eligibilityCode: null, minimumAge: show.minimumAge, customerAge: to.age,
    start: show.start, paid: order.paid, paymentReference: order.paymentReference,
    paymentEntry, refundEntry, refundedAt: order.refundedAt,
    transferredAt: null, admittedAt: ticket.admittedAt, entrance: ticket.entrance,
    note: null, addedAtEffect,
  };
  if (ticket.status === "scanned" || ticket.admittedAt !== null) {
    return { ...base, category: "admitted", reason: "already_admitted", decision: "keep", status: "kept", eligible: true };
  }
  if (at >= show.start - leadMs) {
    const eligible = to.age >= show.minimumAge;
    return {
      ...base, category: "near_start", reason: "show_too_soon", decision: "keep",
      eligible, eligibilityCode: eligible ? null : "age_limit",
    };
  }
  if (show.status !== "published" || show.audience !== "industry") {
    return {
      ...base, category: "unusable",
      reason: show.status !== "published" ? "session_not_published" : "not_industry",
      eligibilityCode: "ineligible_session",
    };
  }
  const eligible = to.age >= show.minimumAge;
  return {
    ...base, category: "transferable",
    reason: eligible ? "transferable" : "age_limit",
    decision: eligible ? "transfer" : "keep",
    eligible, eligibilityCode: eligible ? null : "age_limit",
  };
}

interface Plan {
  quota: PassQuota;
  items: HandoverItem[];
  holds: HandoverHold[];
}

function buildPlan(s: State, passId: string, toId: string, at: number, leadMs: number): Plan {
  const items: HandoverItem[] = [];
  for (const order of s.orders) {
    if (order.pass !== passId) {
      continue;
    }
    for (const ticket of s.tickets.filter(row => row.order === order.id)) {
      if (ticket.status === "void") {
        continue;
      }
      items.push(buildItem(s, passId, order.id, ticket, toId, at, leadMs));
    }
  }
  items.sort((a, b) => a.start - b.start || a.ticket.localeCompare(b.ticket));
  const holds = s.holds.filter(row => row.pass === passId && effectiveHold(row, at)).map(holdView);
  return { quota: passQuota(s, passId, at), items, holds };
}

/* ---------------- 交接单读取与呈现 ---------------- */

export function loadHandover(s: State, id: string): Handover {
  return get(s.handovers, row => row.id === id, "代表交接申请");
}

function refreshItem(s: State, item: HandoverItem): HandoverItem {
  const ticket = s.tickets.find(row => row.id === item.ticket);
  const order = s.orders.find(row => row.id === item.order);
  const entries = order ? s.entries.filter(row => row.order === order.id) : [];
  return {
    ...item,
    admittedAt: ticket?.admittedAt ?? item.admittedAt,
    entrance: ticket?.entrance ?? item.entrance,
    refundedAt: order?.refundedAt ?? item.refundedAt,
    paymentEntry: entries.find(row => row.kind === "payment")?.no ?? item.paymentEntry,
    refundEntry: entries.filter(row => row.kind === "refund").at(-1)?.no ?? item.refundEntry,
  };
}

function refreshHolds(s: State, h: Handover, at: number): HandoverHold[] {
  return s.holds.filter(row => row.pass === h.pass && effectiveHold(row, at)).map(holdView);
}

export function present(s: State, h: Handover, at: number): HandoverView {
  const quota = passQuota(s, h.pass, at);
  const items = h.items.map(item => refreshItem(s, item));
  const pendingPayment = refreshHolds(s, h, at);
  const admitted = items.filter(item => item.category === "admitted");
  const protectedItems = items.filter(item => item.category === "near_start" || item.category === "unusable");
  const transferable = items.filter(item => item.category === "transferable" && item.eligible);
  const ineligible = items.filter(item => item.category === "transferable" && !item.eligible);
  const orderIds = new Set(h.items.map(item => item.order));
  const ledger: LedgerLine[] = s.entries
    .filter(row => orderIds.has(row.order))
    .map(({ no, site, session, order, kind, amount, sponsor, at: entryAt, statement }) =>
      ({ no, site, session, order, kind, amount, sponsor, at: entryAt, statement }));
  const overview: HandoverOverview = { quota, admitted, protected: protectedItems, transferable, ineligible, pendingPayment };
  return {
    ...h, stage: h.status, items, quota, overview, ledger,
    admitted, protected: protectedItems, transferable, ineligible, pendingPayment,
  };
}

export function previewHandover(s: State, passId: string, toId: string, at: number) {
  const pass = get(s.passes, row => row.id === passId, "行业通证");
  get(s.customers, row => row.id === toId, "新代表");
  const plan = buildPlan(s, pass.id, toId, at, LEAD_MS);
  const view = present(s, {
    id: "__preview__", pass: pass.id, head: pass.customer, from: pass.holder, to: toId, at,
    leadMinutes: HANDOVER_LEAD_MINUTES, status: "applied", reason: null,
    items: plan.items, holds: plan.holds, steps: [],
    acceptedAt: null, acceptedBy: null, effectiveAt: null, effectiveBy: null,
    cancelledAt: null, cancelledBy: null,
  }, at);
  return {
    preview: true, pass: pass.id, unit: pass.customer, from: pass.holder, to: toId, at,
    leadMinutes: HANDOVER_LEAD_MINUTES, quota: view.quota,
    admitted: view.admitted, protected: view.protected, transferable: view.transferable,
    ineligible: view.ineligible, pendingPayment: view.pendingPayment, items: view.items,
  };
}

export function handoverDetail(s: State, id: string, viewerId: string | undefined, at: number): HandoverView {
  const h = loadHandover(s, id);
  if (viewerId !== undefined && ![h.head, h.from, h.to].includes(viewerId)) {
    forbidden("无权查看该交接单");
  }
  return present(s, h, at);
}

export function listHandovers(
  s: State, query: { pass?: string; status?: string; actor?: string }, at: number,
) {
  return s.handovers
    .filter(h => (query.pass === undefined || h.pass === query.pass)
      && (query.status === undefined || h.status === query.status)
      && (query.actor === undefined || [h.head, h.from, h.to].includes(query.actor)))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .map(h => {
      const view = present(s, h, at);
      return {
        id: h.id, pass: h.pass, head: h.head, from: h.from, to: h.to, at: h.at,
        stage: h.status, status: h.status,
        leadMinutes: h.leadMinutes, reason: h.reason,
        steps: h.steps, acceptedAt: h.acceptedAt, acceptedBy: h.acceptedBy,
        effectiveAt: h.effectiveAt, effectiveBy: h.effectiveBy,
        cancelledAt: h.cancelledAt, cancelledBy: h.cancelledBy,
        quota: view.quota,
        counts: {
          admitted: h.items.filter(i => i.category === "admitted").length,
          transfer: h.items.filter(i => i.decision === "transfer").length,
          keep: h.items.filter(i => i.decision === "keep").length,
          refund: h.items.filter(i => i.decision === "refund").length,
          pendingPayment: view.pendingPayment.length,
        },
      };
    });
}

export function financeHandover(s: State, id: string, at: number) {
  const view = handoverDetail(s, id, undefined, at);
  const settlements = view.items.map(item => ({
    session: item.session, order: item.order, ticket: item.ticket, seat: item.seat,
    decision: item.decision, status: item.status, from: item.from, to: item.to,
    paid: item.paid, paymentReference: item.paymentReference,
    paymentEntry: item.paymentEntry, refundEntry: item.refundEntry, refundedAt: item.refundedAt,
    outcome: item.status === "refunded" ? "refunded_exit" : "payment_unchanged",
  }));
  return { handover: view, settlements, ledger: view.ledger };
}

/* ---------------- 决定应用与三步流程 ---------------- */

function findItem(h: Handover, target: string): HandoverItem | undefined {
  return h.items.find(i => i.ticket === target || i.key === target || i.order === target || i.session === target);
}

function applyOverrides(h: Handover, overrides: DecisionOverride[]) {
  for (const override of overrides) {
    const item = findItem(h, override.target);
    if (!item) {
      blocked("decision_target_unknown", "交接决定没有对应到该通证下的票或场次", { target: override.target });
    }
    if (item.category === "admitted" && override.decision !== "keep") {
      blocked("item_protected", "原代表已入场的场次是真实记录，不能转交或退票",
        { ticket: item.ticket, session: item.session, category: item.category });
    }
    if (item.category === "near_start" && override.decision === "transfer") {
      blocked("show_too_soon", "距开映不足交接提前量，快开场的票留给原代表仍可入场",
        { ticket: item.ticket, session: item.session, start: item.start, leadMinutes: h.leadMinutes });
    }
    item.decision = override.decision;
    if (override.note !== null) {
      item.note = override.note;
    }
    if (override.decision === "transfer" && item.category === "transferable" && !item.eligible) {
      // 显式坚持转交资格不足的场：接受/生效复核会给出可理解的明细
      item.eligibilityCode = item.eligibilityCode ?? "age_limit";
    }
  }
}

function actorIsHead(actor: Operator, h: Handover) {
  if (actor.role === "customer" && actor.id !== h.head) {
    forbidden("只有参展单位负责人可以办理该交接操作");
  }
}

export function applyHandover(s: State, input: unknown, actor: Operator, at: number): HandoverView {
  const body = object(input);
  const id = requiredId(body, ["id", "application", "handoverId", "handover"], "交接申请");
  if (s.handovers.some(row => row.id === id)) {
    blocked("handover_exists", "交接申请编号已使用", { id });
  }
  const passId = requiredId(body, ["pass", "passId", "pass_id", "passCode"], "行业通证");
  const pass = get(s.passes, row => row.id === passId, "行业通证");
  if (actor.role === "customer" && actor.id !== pass.customer) {
    forbidden("只有参展单位负责人可以发起代表交接");
  }
  const toId = requiredId(body, ["to", "toHolder", "newHolder", "newRepresentative", "representative", "holderId", "holder"], "新代表");
  get(s.customers, row => row.id === toId, "新代表");
  if (toId === pass.holder) {
    blocked("handover_same_holder", "新代表与通证当前指定代表相同");
  }
  const open = s.handovers.find(row => row.pass === pass.id && (row.status === "applied" || row.status === "accepted"));
  if (open) {
    blocked("handover_open", "该通证已有进行中的交接申请，请先完成或撤销后再重送",
      { handover: open.id, status: open.status });
  }
  const leadMinutes = parseLead(body);
  const plan = buildPlan(s, pass.id, toId, at, leadMinutes * MINUTE);
  const h: Handover = {
    id, pass: pass.id, head: pass.customer, from: pass.holder, to: toId, at,
    leadMinutes, status: "applied", reason: null, items: plan.items, holds: plan.holds,
    steps: [{ stage: "applied", at, actor: actor.id }],
    acceptedAt: null, acceptedBy: null, effectiveAt: null, effectiveBy: null,
    cancelledAt: null, cancelledBy: null,
  };
  applyOverrides(h, parseDecisionInput(pick(body, ["decisions", "choices", "resolutions", "items"])));
  s.handovers.push(h);
  return present(s, h, at);
}

export function decideHandover(s: State, input: unknown, actor: Operator, at: number): HandoverView {
  const body = object(input);
  const h = loadHandover(s, requiredId(body, ["id", "handoverId", "handover", "application"], "交接申请"));
  actorIsHead(actor, h);
  if (h.status !== "applied") {
    blocked("handover_locked", "申请已被接受或已终结，不能再调整票的处理决定", { status: h.status });
  }
  const overrides = parseDecisionInput(pick(body, ["decisions", "choices", "resolutions", "items"]));
  if (overrides.length === 0) {
    invalid("请提供需要调整的票或场次决定");
  }
  applyOverrides(h, overrides);
  h.steps.push({
    stage: "decided", at, actor: actor.id,
    note: `调整 ${overrides.length} 项处理决定`,
  });
  return present(s, h, at);
}

interface Failure { session: string; ticket: string; code: string; message: string; details?: unknown }

function transferFailures(s: State, h: Handover, at: number): Failure[] {
  const failures: Failure[] = [];
  const customer = s.customers.find(row => row.id === h.to);
  for (const item of h.items.filter(row => row.decision === "transfer")) {
    const ticket = s.tickets.find(row => row.id === item.ticket);
    const order = s.orders.find(row => row.id === item.order);
    const show = s.sessions.find(row => row.id === item.session);
    if (!ticket || !order || !show) {
      failures.push({ session: item.session, ticket: item.ticket, code: "record_missing", message: "票、订单或场次记录缺失" });
      continue;
    }
    if (ticket.status === "scanned" || ticket.admittedAt !== null) {
      failures.push({ session: show.id, ticket: ticket.id, code: "already_admitted", message: "该票原代表已入场，不能转交" });
    }
    if (ticket.status === "void" || order.status !== "active") {
      failures.push({ session: show.id, ticket: ticket.id, code: "ticket_void", message: "该票已作废或订单已退款" });
    }
    if (show.status !== "published") {
      failures.push({ session: show.id, ticket: ticket.id, code: "session_unpublished", message: "场次未处于可入场的公布状态" });
    }
    if (at >= show.start - h.leadMinutes * MINUTE) {
      failures.push({
        session: show.id, ticket: ticket.id, code: "show_too_soon",
        message: "距开映不足交接提前量，快开场的票留给原代表",
        details: { start: show.start, leadMinutes: h.leadMinutes },
      });
    }
    if (!customer) {
      failures.push({ session: show.id, ticket: ticket.id, code: "representative_missing", message: "新代表观众登记不存在" });
    } else if (customer.age < show.minimumAge) {
      failures.push({
        session: show.id, ticket: ticket.id, code: "age_limit",
        message: `新代表 ${customer.age} 岁，未达到该场 ${show.minimumAge} 岁的年龄要求`,
        details: { age: customer.age, minimumAge: show.minimumAge },
      });
    }
  }
  return failures;
}

export function acceptHandover(s: State, input: unknown, actor: Operator, at: number): HandoverView {
  const body = object(input);
  const h = loadHandover(s, requiredId(body, ["id", "handoverId", "handover", "application"], "交接申请"));
  if (actor.role === "customer" && actor.id !== h.to) {
    forbidden("只有被指定的新代表本人可以确认接受交接");
  }
  if (h.status === "effective") {
    blocked("handover_effective", "交接已经生效");
  }
  if (h.status === "cancelled") {
    blocked("handover_cancelled", "交接申请已撤销或被驳回");
  }
  if (h.status === "accepted") {
    blocked("handover_accepted", "新代表已确认，等待服务办生效");
  }
  const failures = transferFailures(s, h, at);
  if (failures.length > 0) {
    blocked("handover_eligibility", "新代表不满足部分待交接场次的年龄或人员资格，或票已不满足转交条件；请负责人改为保留原代表或退票",
      { items: failures });
  }
  h.status = "accepted";
  h.acceptedAt = at;
  h.acceptedBy = actor.id;
  h.steps.push({ stage: "accepted", at, actor: actor.id });
  return present(s, h, at);
}

/** 生效前把申请之后才付款成单的预留补入交接范围（“交接前已付钱按已购票处理”） */
function reconcileNewTickets(s: State, h: Handover, at: number) {
  const known = new Set(h.items.map(item => item.ticket));
  const plan = buildPlan(s, h.pass, h.to, at, h.leadMinutes * MINUTE);
  for (const item of plan.items) {
    if (!known.has(item.ticket)) {
      item.addedAtEffect = true;
      h.items.push(item);
    }
  }
  h.items.sort((a, b) => a.start - b.start || a.ticket.localeCompare(b.ticket));
}

export function effectHandover(s: State, input: unknown, actor: Operator, at: number): HandoverView {
  const body = object(input);
  const h = loadHandover(s, requiredId(body, ["id", "handoverId", "handover", "application"], "交接申请"));
  if (actor.role === "customer" && actor.id !== h.head) {
    forbidden("只有单位负责人或服务办可以办理交接生效");
  }
  if (h.status === "applied") {
    blocked("handover_not_accepted", "交接申请尚未经新代表确认接受");
  }
  if (h.status === "effective") {
    blocked("handover_effective", "交接已经生效，重复生效不会再次改票");
  }
  if (h.status === "cancelled") {
    blocked("handover_cancelled", "交接申请已撤销或被驳回");
  }
  reconcileNewTickets(s, h, at);
  const failures = transferFailures(s, h, at);
  if (failures.length > 0) {
    blocked("handover_effect_blocked", "生效前复核未通过，交接整体未执行，请处理后重试", { items: failures });
  }
  for (const item of h.items) {
    const ticket = s.tickets.find(row => row.id === item.ticket);
    const order = s.orders.find(row => row.id === item.order);
    if (item.decision === "refund") {
      if (!order) {
        blocked("record_missing", "退票对应的订单缺失", { order: item.order });
      }
      const reason = item.note ?? `代表交接退出（${h.id}），该场不转交新代表`;
      refundOrder(s, order, at, reason);
      item.status = "refunded";
      item.refundedAt = at;
      item.refundEntry = s.entries.filter(row => row.order === order.id && row.kind === "refund").at(-1)?.no
        ?? item.refundEntry;
    } else if (item.decision === "transfer") {
      if (!ticket) {
        blocked("record_missing", "转交对应的票缺失", { ticket: item.ticket });
      }
      ticket.attendee = h.to;
      item.status = "transferred";
      item.transferredAt = at;
    } else {
      if (ticket) {
        ticket.attendee = item.from;
      }
      item.status = "kept";
    }
  }
  const pass = get(s.passes, row => row.id === h.pass, "行业通证");
  pass.holder = h.to;
  h.status = "effective";
  h.effectiveAt = at;
  h.effectiveBy = actor.id;
  h.steps.push({ stage: "effective", at, actor: actor.id });
  return present(s, h, at);
}

export function cancelHandover(s: State, input: unknown, actor: Operator, at: number): HandoverView {
  const body = object(input);
  const h = loadHandover(s, requiredId(body, ["id", "handoverId", "handover", "application"], "交接申请"));
  actorIsHead(actor, h);
  if (h.status === "effective") {
    blocked("handover_effective", "交接已生效，不能撤销；如需退出请按订单退票");
  }
  if (h.status === "cancelled") {
    blocked("handover_cancelled", "交接申请已终结");
  }
  const reasonValue = pick(body, ["reason", "note"]);
  const reason = reasonValue === undefined || reasonValue === null
    ? "单位负责人撤销代表交接"
    : text(reasonValue, "撤销原因", 200);
  h.status = "cancelled";
  h.reason = reason;
  h.cancelledAt = at;
  h.cancelledBy = actor.id;
  h.steps.push({ stage: "cancelled", at, actor: actor.id, note: reason });
  return present(s, h, at);
}

export function rejectHandover(s: State, input: unknown, actor: Operator, at: number): HandoverView {
  const body = object(input);
  const h = loadHandover(s, requiredId(body, ["id", "handoverId", "handover", "application"], "交接申请"));
  if (actor.role === "customer" && actor.id !== h.to) {
    forbidden("只有新代表本人可以驳回交接");
  }
  if (h.status !== "applied") {
    blocked("handover_state", "只有待接受的交接申请可以驳回", { status: h.status });
  }
  const reasonValue = pick(body, ["reason", "note"]);
  const reason = reasonValue === undefined || reasonValue === null
    ? "新代表不接受本次交接"
    : text(reasonValue, "驳回原因", 200);
  h.status = "cancelled";
  h.reason = reason;
  h.cancelledAt = at;
  h.cancelledBy = actor.id;
  h.steps.push({ stage: "cancelled", at, actor: actor.id, note: reason });
  return present(s, h, at);
}

/* ---------------- 入口按到场人识别 ---------------- */

export interface Entitlement {
  ticket: string;
  session: string;
  attendee: string;
  handover: string | null;
  handoverStatus: Handover["status"] | null;
  from: string | null;
  to: string | null;
  kind: "standard" | "protected_record" | "protected_original" | "transferred" | "pending_handover" | "refunded_exit";
  label: string;
  item: { category: HandoverItemCategory; decision: HandoverDecision; status: HandoverItem["status"] } | null;
}

export function ticketEntitlement(s: State, ticket: Ticket): Entitlement {
  const h = [...s.handovers].reverse().find(row => row.items.some(item => item.ticket === ticket.id)) ?? null;
  const item = h?.items.find(row => row.ticket === ticket.id) ?? null;
  const order = s.orders.find(row => row.id === ticket.order);
  const attendee = ticket.attendee || order?.customer || "";
  let kind: Entitlement["kind"] = "standard";
  let label = "普通票";
  if (h && item) {
    if (item.status === "refunded") {
      kind = "refunded_exit";
      label = "该场已因代表交接退出办理退款，票已作废";
    } else if (item.category === "admitted") {
      kind = "protected_record";
      label = "原代表已入场场次，真实记录受保护";
    } else if (h.status === "effective" && item.decision === "transfer" && item.status === "transferred") {
      kind = "transferred";
      label = "已由原代表转交新代表，按原票入场";
    } else if (attendee === h.from) {
      kind = "protected_original";
      label = "快开场或保留场次，仍由原代表入场";
    } else if (h.status === "applied" || h.status === "accepted") {
      kind = "pending_handover";
      label = "代表交接处理中";
    }
  }
  return {
    ticket: ticket.id, session: ticket.session, attendee,
    handover: h?.id ?? null, handoverStatus: h?.status ?? null,
    from: h?.from ?? null, to: h?.to ?? null, kind, label,
    item: item ? { category: item.category, decision: item.decision, status: item.status } : null,
  };
}

export function doorBindings(s: State, sessionId: string) {
  return s.tickets
    .filter(ticket => ticket.session === sessionId && ticket.status !== "void")
    .map(ticket => ({
      ticket: ticket.id, order: ticket.order, seat: ticket.seat, status: ticket.status,
      admittedAt: ticket.admittedAt, entrance: ticket.entrance,
      entitlement: ticketEntitlement(s, ticket),
    }));
}

export function personDoors(s: State, site: string, customerId: string, at: number) {
  const customer = get(s.customers, row => row.id === customerId, "到场代表");
  const tickets = [];
  for (const ticket of s.tickets) {
    const order = s.orders.find(row => row.id === ticket.order);
    const attendee = ticket.attendee || order?.customer || "";
    if (attendee !== customerId) {
      continue;
    }
    const show = s.sessions.find(row => row.id === ticket.session);
    if (!show) {
      continue;
    }
    const venue = screenById(s, show.screen);
    if (venue.site !== site) {
      continue;
    }
    const film = get(s.films, row => row.id === show.film, "影片");
    tickets.push({
      ticket: ticket.id, order: ticket.order, session: show.id, film: film.title,
      start: show.start, end: show.end, site: venue.site, screen: venue.title,
      city: venue.city, format: show.format, audience: show.audience,
      seat: ticket.seat, status: ticket.status, admittedAt: ticket.admittedAt, entrance: ticket.entrance,
      admissionOpen: within(show.start - 30 * MINUTE, show.start + 15 * MINUTE, at),
      entitlement: ticketEntitlement(s, ticket),
    });
  }
  tickets.sort((a, b) => a.start - b.start || a.ticket.localeCompare(b.ticket));
  return { site, customer: { id: customer.id, age: customer.age }, at, tickets };
}

export function handoverSteps(s: State, id: string): HandoverStep[] {
  return loadHandover(s, id).steps;
}

/** 负责人发起交接前查看通证全貌：额度、已入场、已购可交接、待付款预留 */
export function passOverview(s: State, passId: string, viewerId: string | undefined, at: number) {
  const pass = get(s.passes, row => row.id === passId, "行业通证");
  if (viewerId !== undefined && viewerId !== pass.customer && viewerId !== pass.holder) {
    forbidden("无权查看该通证");
  }
  const plan = buildPlan(s, pass.id, pass.holder, at, LEAD_MS);
  const quota = passQuota(s, pass.id, at);
  const admitted = plan.items.filter(i => i.category === "admitted");
  const near = plan.items.filter(i => i.category === "near_start" || i.category === "unusable");
  const purchased = plan.items.filter(i => i.category === "transferable");
  return {
    pass,
    quota,
    at,
    admitted,
    protected: near,
    purchased,
    pendingPayment: plan.holds,
    openHandovers: s.handovers
      .filter(h => h.pass === pass.id && (h.status === "applied" || h.status === "accepted"))
      .map(h => ({ id: h.id, status: h.status, to: h.to, at: h.at })),
  };
}
