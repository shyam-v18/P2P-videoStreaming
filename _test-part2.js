'use strict';
const mm = require('./server/meetingManager');
const { STATUS } = mm;

// ---- 1. Create & inspect ----
const m = mm.createMeeting({ hostId: 'host-1', durationMinutes: 5 });
console.log('id          :', m.meetingId, '(len ' + m.meetingId.length + ')');
console.log('status      :', m.status);
console.log('expiresAt   :', m.expiresAt);
console.log('isFull      :', mm.publicSummary(m).isFull);

// ---- 2. Join as guest ----
mm.on('participantJoined', (info, pid) => console.log('event joined:', pid));
mm.joinMeeting(m.meetingId, 'guest-1');
console.log('status after join:', mm.getMeeting(m.meetingId).status);

// ---- 3. Third user is rejected ----
const check = mm.validateJoin(m.meetingId);
console.log('third-user check :', check.ok, check.code);

// ---- 4. Guest leaves -> back to waiting ----
mm.on('participantLeft', (info, pid) => console.log('event left  :', pid));
mm.leaveMeeting(m.meetingId, 'guest-1');
console.log('status after guest leaves:', mm.getMeeting(m.meetingId).status);

// ---- 5. Host ends -> both notified ----
mm.on('ended', (info, reason) => console.log('event ended :', reason));
mm.endMeeting(m.meetingId);
console.log('final status:', mm.getMeeting(m.meetingId).status);
console.log('remainingMs :', mm.remainingMs(mm.getMeeting(m.meetingId)));

// ---- 6. Bad duration rejected ----
try { mm.createMeeting({ hostId: 'h', durationMinutes: 999 }); }
catch (e) { console.log('bad duration:', e.code, '->', e.message); }

// ---- 7. Unknown meeting ----
console.log('missing     :', mm.validateJoin('DOESNOTEXIST').code);
