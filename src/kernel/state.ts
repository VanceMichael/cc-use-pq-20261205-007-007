import type { DeskCount } from "../accounts/reconcile.js";
import type { Assignment, Copy, Delivery } from "../program/materials.js";
export const TYPES = ["public", "industry", "outdoor"] as const;
export type Audience = typeof TYPES[number];

export const FORMATS = ["subtitled", "original", "described"] as const;
export type Format = typeof FORMATS[number];

export const SEAT_KINDS = ["regular", "accessible", "companion"] as const;
export type SeatKind = typeof SEAT_KINDS[number];
export type Seat = { id: string; row: string; column: number; kind: SeatKind; pair: string | null };

export interface Screen {
  id: string;
  city: string;
  title: string;
  site: string;
  kind: "indoor" | "outdoor";
  seats: Seat[];
  standing: number;
  turnover: number;
  blackouts: Array<{ id: string; start: number; end: number; reason: string }>;
}

export interface Grant {
  id: string;
  film: string;
  cities: string[];
  audiences: Audience[];
  formats: Format[];
  start: number;
  end: number;
  maxShows: number;
  minimumAge: number;
  cancelledAt: number | null;
}

export interface Film {
  id: string;
  title: string;
  minutes: number;
  rightsHolder: string;
}

export interface Session {
  id: string;
  film: string;
  screen: string;
  audience: Audience;
  format: Format;
  start: number;
  end: number;
  saleStart: number;
  saleEnd: number;
  price: number;
  status: "draft" | "published" | "cancelled" | "finished";
  grant: string | null;
  minimumAge: number;
  version: number;
  closedReason: string | null;
}

export interface Pass {
  id: string;
  customer: string;
  holder: string;
  start: number;
  end: number;
  quota: number;
  used: number;
  suspendedAt: number | null;
}

export interface Customer {
  id: string;
  age: number;
}

export interface Voucher {
  id: string;
  city: string;
  amount: number;
  start: number;
  end: number;
  maxClaims: number;
}

export interface Hold {
  id: string;
  session: string;
  customer: string;
  at: number;
  expires: number;
  seats: string[];
  quantity: number;
  showingRevision: number;
  unitPrice: number;
  pass: string | null;
  voucher: string | null;
  discount: number;
  status: "held" | "consumed" | "released" | "expired";
}

export interface Ticket {
  id: string;
  session: string;
  order: string;
  seat: string | null;
  status: "valid" | "scanned" | "void";
  admittedAt: number | null;
  entrance: string | null;
  /** 当前有权凭票入场的代表（观众编号）；交接生效后可改绑新代表，订单付款人保持不变 */
  attendee: string;
}

export interface Order {
  id: string;
  hold: string;
  session: string;
  customer: string;
  at: number;
  subtotal: number;
  discount: number;
  paid: number;
  paymentReference: string | null;
  pass: string | null;
  voucher: string | null;
  ticketIds: string[];
  status: "active" | "refunded";
  refundedAt: number | null;
  refundReason: string | null;
}

export interface Entry {
  no: number;
  site: string;
  session: string;
  order: string;
  kind: "payment" | "refund";
  amount: number;
  sponsor: number;
  at: number;
  statement: string | null;
}

export interface Statement {
  id: string;
  site: string;
  day: number;
  entryNumbers: number[];
  amount: number;
  sponsor: number;
  createdAt: number;
  acknowledgedAt: number | null;
}

export interface QueueItem {
  id: string;
  session: string;
  customer: string;
  quantity: number;
  preference: "regular" | "accessible";
  createdAt: number;
  status: "waiting" | "offered" | "withdrawn" | "expired" | "booked";
  hold: string | null;
}

export interface Scan {
  id: string;
  session: string;
  ticket: string;
  entrance: string;
  time: number;
  result: "accepted" | "duplicate";
  firstScan: string | null;
}

/** 代表交接单状态：申请 -> 接受 -> 生效；撤销/驳回为终态 */
export type HandoverStatus = "applied" | "accepted" | "effective" | "cancelled";
/** 交接单内每张行业票的分类 */
export type HandoverItemCategory =
  | "admitted"        // 原代表已入场，真实记录永久保护
  | "near_start"      // 距开映不足交接提前量，快开场票留给原代表
  | "transferable"    // 已购、时间足够远，可在资格满足时转交
  | "unusable";        // 场次未发布等不能继续使用的情形

export type HandoverDecision = "transfer" | "keep" | "refund";
export type HandoverItemStatus = "planned" | "transferred" | "kept" | "refunded";

export interface HandoverItem {
  key: string;
  session: string;
  order: string;
  ticket: string;
  seat: string | null;
  category: HandoverItemCategory;
  reason: string;
  /** 交接前该票的到场代表 */
  from: string;
  /** 申请的新代表 */
  to: string | null;
  decision: HandoverDecision;
  status: HandoverItemStatus;
  /** 新代表是否满足该场年龄与人员资格（年龄门槛） */
  eligible: boolean;
  eligibilityCode: string | null;
  minimumAge: number;
  customerAge: number | null;
  start: number;
  paid: number;
  paymentReference: string | null;
  paymentEntry: number | null;
  refundEntry: number | null;
  refundedAt: number | null;
  transferredAt: number | null;
  admittedAt: number | null;
  entrance: string | null;
  note: string | null;
  /** 申请之后、生效之前才付款成单而在生效时补入的票 */
  addedAtEffect: boolean;
}

export interface HandoverHold {
  id: string;
  session: string;
  customer: string;
  quantity: number;
  at: number;
  expires: number;
  status: string;
  unitPrice: number;
}

export interface HandoverStep {
  stage: "applied" | "decided" | "accepted" | "effective" | "cancelled";
  at: number;
  actor: string;
  note?: string;
}

export interface Handover {
  id: string;
  pass: string;
  /** 发起交接的单位负责人账户（通证所有人） */
  head: string;
  /** 交接时的原指定代表（通证使用人） */
  from: string;
  /** 申请接收的新代表 */
  to: string;
  at: number;
  /** 转交提前量（分钟）：距开映不足此值的票留给原代表 */
  leadMinutes: number;
  status: HandoverStatus;
  reason: string | null;
  items: HandoverItem[];
  holds: HandoverHold[];
  steps: HandoverStep[];
  acceptedAt: number | null;
  acceptedBy: string | null;
  effectiveAt: number | null;
  effectiveBy: string | null;
  cancelledAt: number | null;
  cancelledBy: string | null;
}

export interface State {
  formatVersion: number;
  revision: number;
  screens: Screen[];
  films: Film[];
  grants: Grant[];
  sessions: Session[];
  customers: Customer[];
  passes: Pass[];
  vouchers: Voucher[];
  holds: Hold[];
  tickets: Ticket[];
  orders: Order[];
  leases: QueueItem[];
  scans: Scan[];
  entries: Entry[];
  statements: Statement[];
  deskCounts: DeskCount[];
  copies: Copy[];
  deliveries: Delivery[];
  assignments: Assignment[];
  handovers: Handover[];
}

export function newState(): State {
  return {
    formatVersion: 1,
    revision: 0,
    screens: [],
    films: [],
    grants: [],
    sessions: [],
    customers: [],
    passes: [],
    vouchers: [],
    holds: [],
    tickets: [],
    orders: [],
    leases: [],
    scans: [],
    entries: [],
    statements: [],
    deskCounts: [],
    copies: [],
    deliveries: [],
    assignments: [],
    handovers: [],
  };
}

/** 兼容早期快照：补齐新集合与票的到场人绑定 */
export function normalizeState(raw: State): State {
  if (!Array.isArray(raw.handovers)) {
    raw.handovers = [];
  }
  for (const ticket of raw.tickets) {
    if (!ticket.attendee) {
      const order = raw.orders.find(row => row.ticketIds.includes(ticket.id));
      ticket.attendee = order?.customer ?? "";
    }
  }
  return raw;
}
