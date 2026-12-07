import assert from "node:assert/strict";
import { test } from "node:test";
import { MINUTE } from "../src/kernel/validation.js";
import { catalogue, day, nextDay, order, sale, station } from "./fixture.js";
import type { Office } from "./fixture.js";

const HOUR = 60 * MINUTE;
const CLOCK = {
  morning: day + 8 * HOUR,
  watch: day + 18 * HOUR,        // 18:00 海口一厅
  near: day + 18 * HOUR + 10 * MINUTE, // 18:10 交接小厅（快开场）
  farA: day + 20 * HOUR,        // 20:00 海口一厅
  farB: day + 21 * HOUR,        // 21:00 交接小厅
  young: day + 22 * HOUR,       // 22:00 海口一厅（18+ 授权）
  pay: day + 23 * HOUR,         // 23:00 交接小厅（交接后才付款）
  extra: day + 24 * HOUR,       // 次日 00:00 交接小厅
};

function industryShow(id: string, start: number, screen: string, overrides: Record<string, unknown> = {}) {
  return {
    id, film: "tides", screen, format: "original", audience: "industry",
    start, saleStart: CLOCK.morning, saleEnd: start - 40 * MINUTE, price: 3500,
    ...overrides,
  };
}

async function annex(office: Office) {
  await office.apply("/program/screens", "program", {
    id: "annex", city: "haikou", site: "north-site", title: "海口交接小厅", kind: "indoor",
    standing: 0, turnover: 0,
    seats: ["C1", "C2", "C3", "C4", "C5"].map((id, i) => ({
      id, kind: "regular", row: "C", column: i + 1,
    })),
  });
}

async function pass(office: Office, id: string, quota: number, holder = "bob") {
  await office.apply("/program/passes", "program", {
    id, customer: "alice", holder, start: day, end: nextDay + DAY_MS, quota,
  });
}

const DAY_MS = 1440 * MINUTE;

test("交接全流程：四分类总览、资格拦截、保留/退票、三步回查、入口识人、财务轨迹与真实额度", async t => {
  const office = await station();
  t.after(office.close);
  await catalogue(office);
  await annex(office);
  // 先发布适用 16 岁授权的五场，再补一份 18 岁授权并发布 young 场
  await office.apply("/program/draft", "program", industryShow("watch", CLOCK.watch, "north-room"));
  await office.apply("/program/draft", "program", industryShow("near", CLOCK.near, "annex"));
  await office.apply("/program/draft", "program", industryShow("far-a", CLOCK.farA, "north-room"));
  await office.apply("/program/draft", "program", industryShow("far-b", CLOCK.farB, "annex"));
  await office.apply("/program/draft", "program", industryShow("pay", CLOCK.pay, "annex"));
  await office.apply("/program/draft", "program", industryShow("extra", CLOCK.extra, "annex"));
  for (const id of ["watch", "near", "far-a", "far-b", "pay", "extra"]) {
    await office.apply("/program/publish", "program", { id });
  }
  await office.apply("/program/grants", "program", {
    id: "adult-18", film: "tides", cities: ["haikou"], audiences: ["industry"],
    formats: ["original"], start: day, end: nextDay, maxShows: 10, minimumAge: 18,
  });
  await office.apply("/program/draft", "program", industryShow("young", CLOCK.young, "north-room"));
  const youngPublished = await office.apply("/program/publish", "program", { id: "young" });
  assert.equal(youngPublished.minimumAge, 18);

  await pass(office, "ho-pass", 6);
  office.advance(CLOCK.morning);
  // 原代表 bob 已购五场行业票
  const bought: Array<[string, string, string, string]> = [
    ["h-watch", "o-watch", "watch", "A1"],
    ["h-near", "o-near", "near", "C1"],
    ["h-fara", "o-far-a", "far-a", "A2"],
    ["h-farb", "o-far-b", "far-b", "C2"],
    ["h-young", "o-young", "young", "A3"],
  ];
  for (const [holdId, orderId, session, seat] of bought) {
    await office.apply("/self/hold", "bob", {
      id: holdId, session, customer: "bob", quantity: 1, seats: [seat], pass: "ho-pass",
    });
    await office.apply("/self/order", "bob", order(orderId, holdId, 3500));
  }
  // watch 已在 17:30 入场，留下真实记录
  office.advance(CLOCK.watch - 30 * MINUTE);
  await office.apply("/venue/scan", "north", {
    id: "scan-watch", session: "watch", ticket: "o-watch~1", entrance: "north",
  });
  // 17:44 原代表尚有一笔待付款预留（pay 场）
  office.advance(day + 17 * HOUR + 44 * MINUTE);
  await office.apply("/self/hold", "bob", {
    id: "pay-later-hold", session: "pay", customer: "bob", quantity: 1, seats: ["C3"], pass: "ho-pass",
  });
  // 17:45 单位负责人 alice 发起交接，新代表 carol（17 岁，满足 16 岁场）
  office.advance(day + 17 * HOUR + 45 * MINUTE);
  const ho = await office.apply("/self/handover", "alice", { id: "ho1", pass: "ho-pass", to: "carol" });
  assert.equal(ho.status, "applied");
  assert.equal(ho.head, "alice");
  assert.equal(ho.from, "bob");
  assert.equal(ho.to, "carol");
  assert.equal(ho.leadMinutes, 30);
  assert.deepEqual(ho.quota, { quota: 6, used: 5, promised: 1, remaining: 0, admitted: 1 });
  assert.deepEqual(ho.admitted.map((i: any) => i.session), ["watch"]);
  assert.deepEqual(ho.protected.map((i: any) => i.session), ["near"]);
  assert.deepEqual(ho.transferable.map((i: any) => i.session), ["far-a", "far-b"]);
  assert.deepEqual(ho.ineligible.map((i: any) => i.session), ["young"]);
  assert.equal(ho.ineligible[0].eligibilityCode, "age_limit");
  assert.equal(ho.ineligible[0].minimumAge, 18);
  assert.equal(ho.ineligible[0].customerAge, 17);
  assert.deepEqual(ho.pendingPayment.map((h: any) => h.id), ["pay-later-hold"]);
  assert.equal(ho.items.length, 5);
  // 预览接口按另一位不足龄代表 dai 给出资格分类
  const previewDai = await office.read("/self/handover/preview?pass=ho-pass&to=dai", "alice");
  assert.equal(previewDai.transferable.length, 0);
  assert.ok(previewDai.ineligible.map((i: any) => i.session).includes("far-a"));
  // 负责人也可不指定新代表先看通证全貌
  const passView = await office.read("/self/pass?id=ho-pass", "alice");
  assert.equal(passView.pass.holder, "bob");
  assert.equal(passView.quota.used, 5);
  assert.equal(passView.quota.promised, 1);
  assert.deepEqual(passView.admitted.map((i: any) => i.session), ["watch"]);
  // 只有单位负责人能发起
  await office.reject("/self/handover", "bob", { id: "ho-bad", pass: "ho-pass", to: "carol" }, "forbidden", 403);
  // 已入场场次是真实记录，任何改写决定都被拒绝
  await office.reject("/self/handover/decide", "alice", {
    id: "ho1", decisions: [{ target: "watch", decision: "refund" }],
  }, "item_protected");
  // 负责人先把资格不足的 young 显式列为转交 -> 新代表接受时得到可理解明细
  await office.apply("/self/handover/decide", "alice", {
    id: "ho1", decisions: [{ target: "young", decision: "transfer" }],
  });
  const blockedAccept = await office.reject(
    "/self/handover/accept", "carol", { id: "ho1" }, "handover_eligibility",
  );
  assert.equal(blockedAccept.details.items[0].session, "young");
  assert.equal(blockedAccept.details.items[0].code, "age_limit");
  const stillApplied = await office.read("/self/handover?id=ho1", "carol");
  assert.equal(stillApplied.status, "applied");
  assert.equal(stillApplied.items.find((i: any) => i.session === "young").decision, "transfer");
  // 负责人改为退票退出
  await office.apply("/self/handover/decide", "alice", {
    id: "ho1",
    decisions: [{ target: "young", decision: "refund", note: "新代表未满18，单位选择退票退出" }],
  });
  // 交接前（生效前）原代表把待支付预留付清 -> 按已购票处理
  office.advance(day + 17 * HOUR + 47 * MINUTE);
  await office.apply("/self/order", "bob", order("o-pay", "pay-later-hold", 3500));
  // 新代表确认（young 已改为退票，待转交仅 far-a/far-b）
  office.advance(day + 17 * HOUR + 48 * MINUTE);
  const accepted = await office.apply("/self/handover/accept", "carol", { id: "ho1" });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.acceptedBy, "carol");
  // 服务办办理生效
  office.advance(day + 17 * HOUR + 49 * MINUTE);
  const done = await office.apply("/program/handover/effect", "program", { id: "ho1" });
  assert.equal(done.status, "effective");
  assert.equal(done.effectiveBy, "office");
  const bySession = new Map<string, any>(done.items.map((i: any): [string, any] => [i.session, i]));
  assert.equal(bySession.get("watch").status, "kept");
  assert.equal(bySession.get("watch").ticket, "o-watch~1");
  assert.equal(bySession.get("near").status, "kept");
  assert.equal(bySession.get("far-a").status, "transferred");
  assert.equal(bySession.get("far-a").to, "carol");
  assert.equal(bySession.get("far-b").status, "transferred");
  // 生效时补入的已付款预留
  assert.equal(bySession.get("pay").status, "transferred");
  assert.equal(bySession.get("pay").addedAtEffect, true);
  assert.equal(bySession.get("young").status, "refunded");
  // 通证持有人已换成新代表；使用数按真实有效权益（5 笔有效订单，young 已退）
  const audit = await office.read("/finance/audit", "finance");
  assert.equal(audit.valid, true, JSON.stringify(audit.issues));
  assert.equal(audit.effectiveHandovers, 1);
  // 快开场的 near 票留给 bob，生效后仍由原代表凭原票入场
  const nearScan = await office.apply("/venue/scan", "north", {
    id: "scan-near", session: "near", ticket: "o-near~1", entrance: "north", attendee: "bob",
  });
  assert.equal(nearScan.scan.result, "accepted");
  assert.equal(nearScan.entitlement.kind, "protected_original");
  // 生效当下售票窗口仍开放：同轮不得再以另一份额度购买；旧代表已不能使用该通证；新代表可买其他场
  await office.reject("/self/hold", "carol", {
    id: "dup-fara", session: "far-a", customer: "carol", quantity: 1, seats: ["A2"], pass: "ho-pass",
  }, "same_round_committed");
  await office.reject("/self/hold", "bob", {
    id: "bob-after", session: "far-a", customer: "bob", quantity: 1, seats: ["A2"], pass: "ho-pass",
  }, "pass_ineligible");
  const extraHold = await office.apply("/self/hold", "carol", {
    id: "h-extra", session: "extra", customer: "carol", quantity: 1, seats: ["C4"], pass: "ho-pass",
  });
  assert.equal(extraHold.pass, "ho-pass");
  // 财务：原有款未变 + 退出退款逐笔可查
  const finance = await office.read("/finance/handover?id=ho1", "finance");
  const youngSettlement = finance.settlements.find((x: any) => x.session === "young");
  assert.equal(youngSettlement.outcome, "refunded_exit");
  assert.ok(youngSettlement.paymentEntry);
  assert.ok(youngSettlement.refundEntry);
  const faraSettlement = finance.settlements.find((x: any) => x.session === "far-a");
  assert.equal(faraSettlement.outcome, "payment_unchanged");
  assert.equal(faraSettlement.refundEntry, null);
  const youngLedger = finance.ledger.filter((x: any) => x.order === "o-young");
  assert.deepEqual(youngLedger.map((x: any) => [x.kind, x.amount]), [["payment", 3500], ["refund", -3500]]);
  const dayBooks = await office.read(`/finance/day?site=north-site&day=${day}`, "finance");
  const refundRow = dayBooks.rows.find((x: any) => x.order === "o-young" && x.kind === "refund");
  assert.equal(refundRow.amount, -3500);
  // 入口按到场人认出受保护原场与转交新场
  const doorsWatch = await office.read("/venue/doors?session=watch", "north");
  const watchBinding = doorsWatch.bindings.find((b: any) => b.ticket === "o-watch~1");
  assert.equal(watchBinding.status, "scanned");
  assert.equal(watchBinding.entitlement.kind, "protected_record");
  assert.equal(watchBinding.entitlement.attendee, "bob");
  const doorsFarA = await office.read("/venue/doors?session=far-a", "north");
  const faraBinding = doorsFarA.bindings.find((b: any) => b.ticket === "o-far-a~1");
  assert.equal(faraBinding.entitlement.kind, "transferred");
  assert.equal(faraBinding.entitlement.attendee, "carol");
  const carolDoors = await office.read("/venue/attendee?customer=carol", "north");
  assert.deepEqual(carolDoors.tickets.map((x: any) => x.session).sort(), ["far-a", "far-b", "pay"]);
  assert.ok(carolDoors.tickets.every((x: any) => x.entitlement.kind === "transferred"));
  const bobDoors = await office.read("/venue/attendee?customer=bob", "north");
  const bobSessions = bobDoors.tickets.map((x: any) => x.session);
  assert.ok(bobSessions.includes("watch"));
  assert.ok(bobSessions.includes("near"));
  const youngPersonRow = bobDoors.tickets.find((x: any) => x.session === "young");
  assert.equal(youngPersonRow.status, "void");
  assert.equal(youngPersonRow.entitlement.kind, "refunded_exit");
  // 19:30 新代表在 far-a 闸机按到场人核票，身份与转交记录一致
  office.advance(CLOCK.farA - 30 * MINUTE);
  const faraScan = await office.apply("/venue/scan", "north", {
    id: "scan-fara", session: "far-a", ticket: "o-far-a~1", entrance: "north", attendee: "carol",
  });
  assert.equal(faraScan.scan.result, "accepted");
  assert.equal(faraScan.entitlement.kind, "transferred");
  // 20:30 far-b：到场人不符得到可理解冲突；正确身份可入场
  office.advance(CLOCK.farB - 30 * MINUTE);
  await office.reject("/venue/scan", "north", {
    id: "scan-farb-bad", session: "far-b", ticket: "o-far-b~1", entrance: "north", attendee: "bob",
  }, "attendee_mismatch");
  const farbScan = await office.apply("/venue/scan", "north", {
    id: "scan-farb", session: "far-b", ticket: "o-far-b~1", entrance: "north", attendee: "carol",
  });
  assert.equal(farbScan.scan.result, "accepted");
  // 三步活动记录可回查且顺序正确；重启后仍在
  const history = await office.read("/program/history?subject=ho1&limit=50", "program");
  const ops = history.records.map((r: any) => r.operation);
  assert.ok(ops.includes("/self/handover"));
  assert.ok(ops.includes("/self/handover/decide"));
  assert.ok(ops.includes("/self/handover/accept"));
  assert.ok(ops.includes("/program/handover/effect"));
  assert.ok(ops.indexOf("/self/handover") < ops.indexOf("/self/handover/accept"));
  assert.ok(ops.indexOf("/self/handover/accept") < ops.indexOf("/program/handover/effect"));
  await office.reopen();
  const afterRestart = await office.read("/self/handover?id=ho1", "carol");
  assert.equal(afterRestart.status, "effective");
  assert.equal(afterRestart.to, "carol");
  const historyAfter = await office.read("/program/history?subject=ho1&limit=50", "program");
  assert.ok(historyAfter.records.some((r: any) => r.operation === "/program/handover/effect"));
  const auditAfter = await office.read("/finance/audit", "finance");
  assert.equal(auditAfter.valid, true, JSON.stringify(auditAfter.issues));
});

test("新代表年龄不符时不自动转票：接受拦截给明细，负责人改保留或退票后原代表仍可入场", async t => {
  const office = await station();
  t.after(office.close);
  await catalogue(office);
  await office.apply("/program/draft", "program", industryShow("s1", CLOCK.watch, "north-room"));
  await office.apply("/program/draft", "program", industryShow("s2", day + 19 * HOUR + 20 * MINUTE, "north-room"));
  await office.apply("/program/publish", "program", { id: "s1" });
  await office.apply("/program/publish", "program", { id: "s2" });
  await pass(office, "p2", 2);
  office.advance(sale);
  await office.apply("/self/hold", "bob", { id: "p2-h1", session: "s1", customer: "bob", quantity: 1, seats: ["A1"], pass: "p2" });
  await office.apply("/self/order", "bob", order("p2-o1", "p2-h1", 3500));
  await office.apply("/self/hold", "bob", { id: "p2-h2", session: "s2", customer: "bob", quantity: 1, seats: ["A2"], pass: "p2" });
  await office.apply("/self/order", "bob", order("p2-o2", "p2-h2", 3500));
  office.advance(sale + 30 * MINUTE);
  const ho = await office.apply("/self/handover", "alice", { id: "ho2", pass: "p2", to: "dai" });
  assert.deepEqual(ho.ineligible.map((i: any) => i.session).sort(), ["s1", "s2"]);
  assert.equal(ho.transferable.length, 0);
  assert.ok(ho.items.every((i: any) => i.decision === "keep"));
  // 负责人试图把不足龄场交给 dai，接受被拦截并给出逐场明细
  await office.apply("/self/handover/decide", "alice", {
    id: "ho2", decisions: [{ target: "s1", decision: "transfer" }],
  });
  const blocked = await office.reject("/self/handover/accept", "dai", { id: "ho2" }, "handover_eligibility");
  assert.equal(blocked.details.items[0].session, "s1");
  assert.equal(blocked.details.items[0].code, "age_limit");
  assert.deepEqual(blocked.details.items[0].details, { age: 15, minimumAge: 16 });
  // 负责人在售票窗口时段内改为：s1 继续保留原代表，s2 退票
  await office.apply("/self/handover/decide", "alice", {
    id: "ho2", decisions: [{ target: "s1", decision: "keep" }],
  });
  await office.apply("/self/handover/decide", "alice", {
    id: "ho2", decisions: [{ target: "s2", decision: "refund", note: "dai 不满16岁，该场退出" }],
  });
  const accepted = await office.apply("/self/handover/accept", "dai", { id: "ho2" });
  assert.equal(accepted.status, "accepted");
  const done = await office.apply("/self/handover/effect", "alice", { id: "ho2" });
  assert.equal(done.status, "effective");
  const s1Item = done.items.find((i: any) => i.session === "s1");
  const s2Item = done.items.find((i: any) => i.session === "s2");
  assert.equal(s1Item.status, "kept");
  assert.equal(s1Item.ticket, "p2-o1~1");
  assert.equal(s2Item.status, "refunded");
  assert.ok(s2Item.refundEntry);
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
  const fin = await office.read("/finance/handover?id=ho2", "finance");
  assert.equal(fin.settlements.find((x: any) => x.session === "s1").outcome, "payment_unchanged");
  assert.equal(fin.settlements.find((x: any) => x.session === "s2").outcome, "refunded_exit");
  // 保留给原代表的 s1，在入场窗口由 bob 凭原票正常入场
  office.advance(CLOCK.watch - 30 * MINUTE);
  const scan = await office.apply("/venue/scan", "north", {
    id: "p2-scan", session: "s1", ticket: "p2-o1~1", entrance: "north", attendee: "bob",
  });
  assert.equal(scan.scan.result, "accepted");
  assert.equal(scan.entitlement.kind, "protected_original");
  const doors = await office.read("/venue/doors?session=s1", "north");
  assert.equal(doors.bindings[0].entitlement.attendee, "bob");
});

test("重送返回原回执，同编号与并发申请/接受/生效给出可理解结果，撤销后可重送、新代表可驳回", async t => {
  const office = await station();
  t.after(office.close);
  await catalogue(office);
  await office.apply("/program/draft", "program", industryShow("s1", CLOCK.watch, "north-room"));
  await office.apply("/program/publish", "program", { id: "s1" });
  await pass(office, "p3", 1);
  await pass(office, "p4", 2);
  await pass(office, "p5", 1);
  await pass(office, "p6", 1);

  const payload = { id: "ho3", pass: "p3", to: "carol" };
  const first = await office.post("/self/handover", "alice", payload, "ho-key-1");
  assert.equal(first.status, 201);
  const replay = await office.post("/self/handover", "alice", payload, "ho-key-1");
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replay, true);
  assert.deepEqual(replay.body.data, first.body.data);
  const mismatch = await office.post("/self/handover", "alice", { ...payload, to: "dai" }, "ho-key-1");
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.error, "key_reused");
  await office.reject("/self/handover", "alice", { id: "ho3", pass: "p3", to: "carol" }, "handover_exists");

  const race = await Promise.all([
    office.post("/self/handover", "alice", { id: "ho4a", pass: "p4", to: "carol" }, "race-a"),
    office.post("/self/handover", "alice", { id: "ho4b", pass: "p4", to: "carol" }, "race-b"),
  ]);
  assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
  const loser = race.find(r => r.status === 409)!;
  assert.equal(loser.body.error, "handover_open");
  assert.ok(loser.body.details.handover);

  const acceptRace = await Promise.all([
    office.post("/self/handover/accept", "carol", { id: "ho3" }, "acc-1"),
    office.post("/self/handover/accept", "carol", { id: "ho3" }, "acc-2"),
  ]);
  assert.deepEqual(acceptRace.map(r => r.status).sort(), [201, 409]);
  assert.equal(acceptRace.find(r => r.status === 409)!.body.error, "handover_accepted");

  const effectRace = await Promise.all([
    office.post("/program/handover/effect", "program", { id: "ho3" }, "eff-1"),
    office.post("/program/handover/effect", "program", { id: "ho3" }, "eff-2"),
  ]);
  assert.deepEqual(effectRace.map(r => r.status).sort(), [201, 409]);
  assert.equal(effectRace.find(r => r.status === 409)!.body.error, "handover_effective");
  await office.reject("/self/handover/accept", "carol", { id: "ho3" }, "handover_effective");

  await office.apply("/self/handover", "alice", { id: "ho5", pass: "p5", to: "carol" });
  const cancelled = await office.apply("/self/handover/cancel", "alice", { id: "ho5", reason: "负责人暂不更换" });
  assert.equal(cancelled.status, "cancelled");
  const reapply = await office.apply("/self/handover", "alice", { id: "ho5b", pass: "p5", to: "dai" });
  assert.equal(reapply.status, "applied");

  await office.apply("/self/handover", "alice", { id: "ho6", pass: "p6", to: "carol" });
  const rejected = await office.apply("/self/handover/reject", "carol", { id: "ho6", reason: "我这段时间无法参会" });
  assert.equal(rejected.status, "cancelled");
  await office.apply("/self/handover", "alice", { id: "ho7", pass: "p6", to: "carol" });
  await office.reject("/self/handover/reject", "bob", { id: "ho7" }, "forbidden", 403);

  const financeList = await office.read("/finance/handovers?pass=p3", "finance");
  assert.equal(financeList[0].id, "ho3");
  assert.equal(financeList[0].status, "effective");
  const programList = await office.read("/program/handovers?status=effective", "program");
  assert.ok(programList.some((h: any) => h.id === "ho3"));
});

test("同一通证同一场轮次只有一份承诺：交接前后重复购买均被拒，生效后新代表可购其他场", async t => {
  const office = await station();
  t.after(office.close);
  await catalogue(office);
  await annex(office);
  await office.apply("/program/draft", "program", industryShow("r1", CLOCK.watch, "north-room"));
  await office.apply("/program/draft", "program", industryShow("r2", CLOCK.farA, "annex"));
  await office.apply("/program/publish", "program", { id: "r1" });
  await office.apply("/program/publish", "program", { id: "r2" });
  await pass(office, "pq", 2);
  office.advance(sale);
  await office.apply("/self/hold", "bob", { id: "q-h1", session: "r1", customer: "bob", quantity: 1, seats: ["A1"], pass: "pq" });
  await office.apply("/self/order", "bob", order("q-o1", "q-h1", 3500));
  office.advance(sale + MINUTE);
  const ho = await office.apply("/self/handover", "alice", { id: "hq", pass: "pq", to: "carol" });
  assert.deepEqual(ho.transferable.map((i: any) => i.session), ["r1"]);
  await office.reject("/self/hold", "bob", {
    id: "q-dup-bob", session: "r1", customer: "bob", quantity: 1, seats: ["A2"], pass: "pq",
  }, "same_round_committed");
  await office.reject("/self/hold", "carol", {
    id: "q-carol-early", session: "r1", customer: "carol", quantity: 1, seats: ["A2"], pass: "pq",
  }, "pass_ineligible");
  await office.apply("/self/handover/accept", "carol", { id: "hq" });
  await office.apply("/self/handover/effect", "alice", { id: "hq" });
  await office.reject("/self/hold", "carol", {
    id: "q-dup-carol", session: "r1", customer: "carol", quantity: 1, seats: ["A2"], pass: "pq",
  }, "same_round_committed");
  const second = await office.apply("/self/hold", "carol", {
    id: "q-h2", session: "r2", customer: "carol", quantity: 1, seats: ["C1"], pass: "pq",
  });
  assert.equal(second.pass, "pq");
  assert.equal((await office.read("/finance/audit", "finance")).valid, true);
  office.advance(CLOCK.watch - 30 * MINUTE);
  const scan = await office.apply("/venue/scan", "north", {
    id: "q-scan", session: "r1", ticket: "q-o1~1", entrance: "north", attendee: "carol",
  });
  assert.equal(scan.scan.result, "accepted");
  assert.equal(scan.entitlement.kind, "transferred");
  const doors = await office.read("/venue/doors?session=r1", "north");
  const binding = doors.bindings.find((b: any) => b.ticket === "q-o1~1");
  assert.equal(binding.entitlement.attendee, "carol");
});

test("连字符别名路径与中文决定词可用，非相关方不能查看交接单，未知目标给出冲突", async t => {
  const office = await station();
  t.after(office.close);
  await catalogue(office);
  await office.apply("/program/draft", "program", industryShow("s1", CLOCK.watch, "north-room"));
  await office.apply("/program/publish", "program", { id: "s1" });
  await pass(office, "p7", 1);
  office.advance(sale);
  await office.apply("/self/hold", "bob", { id: "a-h", session: "s1", customer: "bob", quantity: 1, seats: ["A1"], pass: "p7" });
  await office.apply("/self/order", "bob", order("a-o", "a-h", 3500));
  office.advance(sale + 2 * MINUTE);
  // 连字符别名申请
  const ho = await office.apply("/self/handover-apply", "alice", { id: "ha", pass: "p7", to: "carol" });
  assert.equal(ho.status, "applied");
  assert.deepEqual(ho.transferable.map((i: any) => i.session), ["s1"]);
  // 中文决定词“保留”被解析为 keep
  await office.apply("/self/handover/decide", "alice", {
    id: "ha", decisions: [{ target: "s1", decision: "保留" }],
  });
  const detail = await office.read("/self/handover?id=ha", "carol");
  assert.equal(detail.items[0].decision, "keep");
  // 决定目标不存在
  await office.reject("/self/handover/decide", "alice", {
    id: "ha", decisions: [{ target: "no-such-ticket", decision: "keep" }],
  }, "decision_target_unknown");
  // 非交接相关观众不能查看
  const forbiddenRead = await office.request("/self/handover?id=ha", { actor: "dai" });
  assert.equal(forbiddenRead.status, 403);
  assert.equal(forbiddenRead.body.error, "forbidden");
  // 新代表经连字符别名接受，负责人经连字符别名生效
  await office.apply("/self/handover-accept", "carol", { id: "ha" });
  const done = await office.apply("/self/handover-effect", "alice", { id: "ha" });
  assert.equal(done.status, "effective");
  assert.equal(done.items[0].status, "kept");
  const passView = await office.read("/self/pass?id=p7", "alice");
  assert.equal(passView.pass.holder, "carol");
  // 服务办列表别名查询
  const listed = await office.read("/program/handovers?id=ha", "program");
  assert.equal(listed.id, "ha");
  assert.equal(listed.status, "effective");
});
