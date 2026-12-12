/** Synthetic demo fixtures for the agreed Prisma 6 schema. Run only against a disposable DB.
 * Usage: npx tsx prisma/seed.ts (after prisma generate and migrations).
 * Existing fixture IDs are upserted; unrelated rows are never deleted.
 * Use a fresh database for repeatable integration tests after agent execution.
 * Active scenarios use the current clock, with their original time offsets.
 */
import { PrismaClient, Prisma } from '@prisma/client';
const prisma = new PrismaClient();
type DB = Prisma.TransactionClient;
const DAY = '2026-12-10';
const seedNow = new Date();
seedNow.setUTCSeconds(0, 0);
const fixtureTime = (time: string, day = DAY) => Date.parse(`${day}T${time}:00Z`);
const shift = seedNow.getTime() - fixtureTime('10:00');
const at = (time: string, day: string | number = DAY) =>
  new Date(typeof day === 'number' ? day + fixtureTime(time) - fixtureTime('00:00') : fixtureTime(time, day) + shift);
const utcTime = (date: Date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const A = { latitude: 50.4501, longitude: 30.5234 };
const B = { latitude: 50.4681, longitude: 30.5234 };
const C = { latitude: 50.4501, longitude: 30.5500 };
type Point = typeof A;
type TripStatus = 'SCHEDULED' | 'IN_PROGRESS' | 'COMPLETED';
type ItemStatus = 'SCHEDULED' | 'PICKED_UP' | 'DROPPED_OFF' | 'NO_SHOW';
async function driver(db: DB, id: string, capacity = 6) {
  await db.driver.upsert({where:{id},create:{id,firstName:'Demo',lastName:id,status:'ACTIVE'},update:{status:'ACTIVE'}});
  const v = {id:`V-${id}`,plateNumber:`DEMO-${id}`,capacity};
  await db.vehicle.upsert({where:{id:v.id},create:v,update:v});
}
async function worker(db: DB, id: string) {
  const data={id,firstName:'Demo',lastName:id};
  await db.worker.upsert({where:{id},create:data,update:data});
}
async function trip(db: DB, n: string, d: string, start: string, end: string, status: TripStatus, stops: {time:string;point:Point}[], day: string | number = DAY) {
  const id=`TRIP-${n}`;
  const data={id,driverId:d,vehicleId:`V-${d}`,status,scheduledStartAt:at(start,day),scheduledEndAt:at(end,day),createdAt:at('00:00',day)};
  await db.driverOrder.upsert({where:{id},create:data,update:data});
  for(const [i,s] of stops.entries()) {
    const row={id:`STOP-${n}-${i+1}`,driverOrderId:id,sequence:i+1,...s.point,scheduledAt:at(s.time,day)};
    await db.driverOrderStop.upsert({where:{id:row.id},create:row,update:row});
  }
  return id;
}
async function item(db: DB,n:string,t:string,w:string,status:ItemStatus,pick=1,drop=2,count=1,customer='C-DEMO',day: string | number = DAY) {
  await worker(db,w);
  const orderId=`BK-${n}`;
  const order: Prisma.OrderUncheckedCreateInput={id:orderId,customerId:customer,status:status==='DROPPED_OFF'||status==='NO_SHOW'?'COMPLETED':status==='PICKED_UP'?'IN_PROGRESS':'CONFIRMED',createdAt:at('00:00',day)};
  await db.order.upsert({where:{id:orderId},create:order,update:order});
  const row={id:`ITEM-${n}`,driverOrderId:`TRIP-${t}`,orderId,workerId:w,pickupStopId:`STOP-${t}-${pick}`,dropoffStopId:`STOP-${t}-${drop}`,plannedWorkerCount:count,activeWorkerCount:status==='NO_SHOW'?0:count,status};
  await db.driverOrderItem.upsert({where:{id:row.id},create:row,update:row});
}
async function event(db: DB,n:string,t:string,d:string,time:string,type:Prisma.DriverOrderEventUncheckedCreateInput['type'],itemN?:string,stop?:number,day: string | number = DAY,metadata?:Prisma.InputJsonValue){
  const row:Prisma.DriverOrderEventUncheckedCreateInput={id:`E-${n}`,driverOrderId:`TRIP-${t}`,actorId:d,actorType:'DRIVER',source:'DRIVER_APP',type,occurredAt:at(time,day),itemId:itemN?`ITEM-${itemN}`:null,stopId:stop?`STOP-${t}-${stop}`:null,...(metadata===undefined?{}:{metadata})};
  await db.driverOrderEvent.upsert({where:{id:row.id},create:row,update:row});
}
async function gps(db:DB,n:string,t:string,d:string,time:string,point:Point,day: string | number = DAY){
  const row={id:`GPS-${n}`,driverId:d,driverOrderId:`TRIP-${t}`,...point,accuracyMeters:8,recordedAt:at(time,day)};
  await db.driverLocation.upsert({where:{id:row.id},create:row,update:row});
}
async function msg(db:DB,id:string,senderId:string,senderRole:Prisma.MessageUncheckedCreateInput['senderRole'],recipientId:string,recipientRole:Prisma.MessageUncheckedCreateInput['recipientRole'],content:string,time:string,t?:string,inc?:string,day: string | number = DAY){
  const row:Prisma.MessageUncheckedCreateInput={id,senderId,senderRole,recipientId,recipientRole,content,createdAt:at(time,day),driverOrderId:t?`TRIP-${t}`:null,incidentId:inc?`INC-${inc}`:null,kind:'TEXT'};
  await db.message.upsert({where:{id},create:row,update:row});
}
async function incident(db:DB,n:string,reporterId:string,reporterRole:Prisma.IncidentUncheckedCreateInput['reporterRole'],description:string,time:string,t?:string,day: string | number = DAY,historical=false){
  const row:Prisma.IncidentUncheckedCreateInput={id:`INC-${n}`,reporterId,reporterRole,description,driverOrderId:t?`TRIP-${t}`:null,createdAt:at(time,day),status:historical?'ESCALATED':'OPEN',categories:[]};
  // Do not preload model classifications, resolutions or expected outcomes.
  await db.incident.upsert({where:{id:row.id},create:row,update:row});
}
async function payment(db:DB,n:string,amount:number,type:'CHARGE'|'NO_SHOW_FEE',time:string){
  const row={id:`PAY-${n}`,orderId:`BK-${n}`,amount,currency:'USD',type,status:'SUCCEEDED' as const,createdAt:at(time)};
  await db.payment.upsert({where:{id:row.id},create:row,update:row});
}
async function noShow(db:DB){
  await driver(db,'D-101');
  await trip(db,'101','D-101','08:00','08:35','COMPLETED',[{time:'08:00',point:A},{time:'08:35',point:B}]);
  await item(db,'101','101','P-101','NO_SHOW');
  await event(db,'101','101','D-101','07:58','DRIVER_ARRIVED','101',1);
  await event(db,'101-wait','101','D-101','07:58','WAITING_STARTED','101',1);
  await event(db,'102','101','D-101','08:10','PASSENGER_NO_SHOW','101',1);
  for(let i=0;i<=12;i++) await gps(db,`101-${i}`,'101','D-101',i<2?`07:${58+i}`:`08:${String(i-2).padStart(2,'0')}`,{latitude:A.latitude+0.00003,longitude:A.longitude});
  await gps(db,'101-exit','101','D-101','08:11',{latitude:A.latitude+0.003,longitude:A.longitude});
  await event(db,'103','101','D-101','08:11','TRIP_COMPLETED');
  await payment(db,'101',1500,'NO_SHOW_FEE','08:12');
  await incident(db,'101','P-101','WORKER','I told the driver I was running a little late. He agreed to wait, but left anyway and I was charged.','08:15','101');
  await msg(db,'M101','P-101','WORKER','D-101','DRIVER','I will be there in 12 minutes. Can you wait for me?','07:59','101');
  await msg(db,'M102','D-101','DRIVER','P-101','WORKER','Sure, no problem. I will wait.','08:00','101');
}
async function delay(db:DB){
  await driver(db,'D-201');
  await trip(db,'200','D-201','09:30','10:15','IN_PROGRESS',[{time:'09:30',point:A},{time:'10:15',point:B}]);
  await item(db,'200','200','P-200','PICKED_UP');
  await event(db,'200','200','D-201','09:30','PASSENGER_PICKED_UP','200',1);
  await gps(db,'200','200','D-201','10:00',{latitude:50.459,longitude:30.5234});
  await trip(db,'201','D-201','10:30','11:05','SCHEDULED',[{time:'10:30',point:B},{time:'11:05',point:C}]);
  await item(db,'201','201','P-201','SCHEDULED');
  await event(db,'201','201','D-201','10:00','DRIVER_DELAY_REPORTED',undefined,undefined,DAY,{reportedAvailableAt:at('11:00').toISOString()});
  await incident(db,'201','D-201','DRIVER',`I am stuck in traffic and will not make the pickup scheduled for ${utcTime(at('10:30'))}. I think I will be available around ${utcTime(at('11:00'))}.`,'10:00','201');
}
async function completion(db:DB){
  await driver(db,'D-301');
  await trip(db,'301','D-301','09:00','09:35','COMPLETED',[{time:'09:00',point:C},{time:'09:35',point:B}]);
  await item(db,'301','301','P-301','DROPPED_OFF');
  await event(db,'301','301','D-301','09:00','TRIP_STARTED');
  await event(db,'301-pickup','301','D-301','09:00','PASSENGER_PICKED_UP','301',1);
  await gps(db,'301-start','301','D-301','09:00',C);
  await gps(db,'301-end','301','D-301','09:20',A);
  await event(db,'302-drop','301','D-301','09:20','PASSENGER_DROPPED_OFF','301',2,DAY,A);
  await event(db,'302','301','D-301','09:20','TRIP_COMPLETED',undefined,undefined,DAY,A);
  await payment(db,'301',4000,'CHARGE','09:21');
  await incident(db,'301','P-301','WORKER','The driver said he would not go any further because of traffic. I had to make my own way to the destination.','09:40','301');
  await msg(db,'M301','P-301','WORKER','SUPPORT','SUPPORT','The driver said he would not go any further because of traffic. I had to make my own way to the destination.','09:40','301','301');
  await msg(db,'M302','D-301','DRIVER','SUPPORT','SUPPORT','There was traffic ahead, and the passenger agreed to get out early.','09:45','301','301');
}
async function multiStop(db:DB){
  const day = seedNow.getTime() - (fixtureTime('09:21') - fixtureTime('00:00'));
  await driver(db,'D-401');
  await trip(db,'401','D-401','09:00','09:40','IN_PROGRESS',[{time:'09:00',point:A},{time:'09:10',point:{latitude:50.455,longitude:30.53}},{time:'09:20',point:C},{time:'09:40',point:B}],day);
  for(const [i,w] of ['A','B','C','D'].entries()){
    const pick=Math.min(i+1,3);const n=`401-${w}`;
    await item(db,n,'401',`P-${n}`,'PICKED_UP',pick,4,1,'C-DEMO',day);
    await event(db,n,'401','D-401',['09:00','09:10','09:20'][pick-1],'PASSENGER_PICKED_UP',n,pick,day);
  }
  await gps(db,'401','401','D-401','09:20',C,day);
  await incident(db,'401','P-401-A','WORKER','I left my documents at the first pickup stop. Can we go back? The others seem to be fine with it.','09:21','401',day);
  // Script B accepting a delay, C requiring arrival within five minutes of
  // the scheduled arrival, and D initially silent.
  // A separate return booking is a proposal only; no create-booking tool.
}
async function lostItem(db:DB){
  const day='2026-12-09';
  const times=[['17:30','18:00'],['19:15','19:45'],['20:20','20:50'],['22:40','23:00'],['23:30','23:55']];
  const reports=['I did not find anything after the trip.','Someone left a dark bag with electronic equipment on the back seat.',null,'I found a black backpack with clothes inside.','Nothing was found.'];
  for(let i=0;i<5;i++){
    const n=String(501+i),d=`D-${n}`;
    await driver(db,d);
    await trip(db,n,d,times[i][0],times[i][1],'COMPLETED',[{time:times[i][0],point:A},{time:times[i][1],point:B}],day);
    await item(db,n,n,'P-501','DROPPED_OFF',1,2,1,'C-DEMO',day);
    await event(db,`${n}-pickup`,n,d,times[i][0],'PASSENGER_PICKED_UP',n,1,day);
    await event(db,`${n}-drop`,n,d,times[i][1],'PASSENGER_DROPPED_OFF',n,2,day);
    const report=reports[i];if(report) await msg(db,`M${n}`,d,'DRIVER','SUPPORT','SUPPORT',report,times[i][1],n,undefined,day);
  }
  // Later scripted responses: worker describes a distinctive patch and laptop
  // brand; D-502 independently confirms them; D-503 reports nothing found.
  // Do not disclose verification details to unrelated claimants.
  await incident(db,'501','P-501','WORKER',`I left a black backpack with a laptop in one of the cars between ${utcTime(at('17:30',day))} and ${utcTime(at('23:55',day))}. It might have been after my meeting.`,'08:30');
}
async function complaint(db:DB){
  await driver(db,'D-601');await driver(db,'D-607');
  const complaints=['The driver left without picking up the worker.','The driver said he would not wait any longer.','A worker was not picked up at the second stop.','It was too cold inside the vehicle.','The driver did not complete the scheduled pickup.','The driver missed one of our workers at the pickup stop again. This is not the first time.','The driver skipped the pickup.'];
  const dates=['2026-12-01','2026-12-02','2026-12-03','2026-12-04','2026-12-05',DAY,'2026-12-06'];
  for(let i=0;i<7;i++){
    const n=String(601+i),d=i===6?'D-607':'D-601',day=dates[i],skip=[0,2,4,5,6].includes(i);
    await trip(db,n,d,'07:00','07:40','COMPLETED',[{time:'07:00',point:A},{time:'07:15',point:C},{time:'07:40',point:B}],day);
    // A second-stop manifest for the relevant item; another worker boards at first stop.
    await item(db,`${n}-other`,n,`P-${n}-other`,'DROPPED_OFF',1,3,1,'C-601',day);
    await event(db,`${n}-other-pick`,n,d,'07:00','PASSENGER_PICKED_UP',`${n}-other`,1,day);
    await event(db,`${n}-other-drop`,n,d,'07:40','PASSENGER_DROPPED_OFF',`${n}-other`,3,day);
    await item(db,n,n,`P-${n}`,skip?'NO_SHOW':i===1?'SCHEDULED':'DROPPED_OFF',2,3,1,'C-601',day);
    if(skip){await event(db,`${n}-skip`,n,d,'07:15','STOP_SKIPPED',n,2,day);await gps(db,`${n}-skip`,n,d,'07:15',B,day);}
    if(i===3){await event(db,`${n}-pickup`,n,d,'07:15','PASSENGER_PICKED_UP',n,2,day);await event(db,`${n}-drop`,n,d,'07:40','PASSENGER_DROPPED_OFF',n,3,day);}
    await event(db,`${n}-end`,n,d,'07:40','TRIP_COMPLETED',undefined,undefined,day);
    await incident(db,n,'C-601','CUSTOMER',complaints[i],'08:00',n,day,i!==5);
    if(i===1) await msg(db,'M602','D-601','DRIVER','SUPPORT','SUPPORT','I cannot wait any longer.','07:14',n,n,day);
  }
  await msg(db,'M606','D-601','DRIVER','SUPPORT','SUPPORT','I skipped the second stop because I was running behind schedule.','08:05','606','606');
  await incident(db,'608','C-601','CUSTOMER',`We are following up about the worker who was not picked up on ${at('07:15','2026-12-03').toISOString().slice(0,10)} UTC.`,'10:00','603','2026-12-03',true);
}
async function main(){
  await prisma.$transaction(async db=>{
    await noShow(db);await delay(db);await completion(db);await multiStop(db);await lostItem(db);await complaint(db);
  },{timeout:60000});
  console.log('Seed complete. Open demo incidents: INC-101, INC-201, INC-301, INC-401, INC-501, INC-606');
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>prisma.$disconnect());
