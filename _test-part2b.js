'use strict';
const { MeetingManager } = require('./server/meetingManager');
const mm = new MeetingManager();

mm.on('expired', (info) => {
  console.log('EXPIRED event fired for', info.meetingId, '| reason =', info.endReason);
  process.exit(0);
});

const m = mm.createMeeting({ hostId: 'h', durationMinutes: 1 });

// Fake the clock forward instead of waiting 60s:
mm._clock = () => Date.parse(m.expiresAt) + 1;
console.log('swept ids  :', mm.sweepExpired());
