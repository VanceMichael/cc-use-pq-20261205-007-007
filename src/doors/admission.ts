import type { Scan, State } from "../kernel/state.js";
import { blocked, get, id, MINUTE, object, text, timestamp, within } from "../kernel/validation.js";
import { screenById, screening } from "../program/calendar.js";
import { entrances } from "../booking/inventory.js";
import { doorBindings, ticketEntitlement } from "../handover/handover.js";

export function scanTicket(s: State,input: unknown,site: string) {
  const body=object(input,["id","session","ticket","entrance","at","attendee","customer"]);
  const show=screening(s,id(body.session,"场次"));
  const venue=screenById(s,show.screen);
  const at=timestamp(body.at,"核票时点");
  const gate=id(body.entrance,"入口");
  if(site!==venue.site || !entrances(venue).includes(gate)) {
    blocked("wrong_entrance","入口与本场放映点不符");
  }
  if(show.status!=="published" || !within(show.start-30*MINUTE,show.start+15*MINUTE,at)) {
    blocked("admission_closed","本场尚未开放入场、已停止入场或已撤销");
  }
  const ticket=get(s.tickets,x=>x.id===text(body.ticket,"票号",80),"票");
  if(ticket.session!==show.id || ticket.status==="void") {
    blocked("wrong_ticket","票不适用于该场或已经作废");
  }
  // 入口按到场人核对：若闸机登记了到场代表，必须与票当前绑定的代表一致
  const declared=body.attendee ?? body.customer;
  if(declared!==undefined && declared!==null) {
    const arrival=id(declared,"到场代表");
    const entitlement=ticketEntitlement(s,ticket);
    if(entitlement.attendee!==arrival) {
      blocked("attendee_mismatch","到场人与票面上当前有权入场的代表不符",
        {ticket:ticket.id,expected:entitlement.attendee,arrival,handover:entitlement.handover,kind:entitlement.kind});
    }
  }
  const key=id(body.id,"核票凭据");
  if(s.scans.some(x=>x.id===key)) {
    blocked("scan_key","核票凭据编号重复");
  }
  const first=s.scans.find(x=>x.ticket===ticket.id && x.result==="accepted");
  if(first && at<first.time) {
    blocked("out_of_order_scan","在线核票时间早于已确认的入场记录");
  }
  const scan:Scan={ id:key,session:show.id,ticket:ticket.id,entrance:gate,time:at,
    result:first ? "duplicate" : "accepted",firstScan:first?.id??null };
  if(!first) {
    ticket.status="scanned";
    ticket.admittedAt=at;
    ticket.entrance=gate;
  }
  s.scans.push(scan);
  return {scan,ticket,entitlement:ticketEntitlement(s,ticket)};
}

export function doorCounts(s: State,key: string,site: string) {
  const show=screening(s,key);
  if(screenById(s,show.screen).site!==site) {
    blocked("wrong_site","场次属于另一场馆");
  }
  const tickets=s.tickets.filter(x=>x.session===key);
  const scans=s.scans.filter(x=>x.session===key);
  return {
    session:key,site,
    sold:tickets.filter(x=>x.status!=="void").length,
    admitted:tickets.filter(x=>x.status==="scanned").length,
    duplicate:scans.filter(x=>x.result==="duplicate").length,
    entrances:entrances(screenById(s,show.screen)).map(name=>({
      entrance:name,
      admitted:scans.filter(x=>x.entrance===name && x.result==="accepted").length,
    })),
    // 每张票当前绑定的到场代表及交接身份，供入口按到场人认出受保护原场与转交新场
    bindings:doorBindings(s,key),
  };
}
