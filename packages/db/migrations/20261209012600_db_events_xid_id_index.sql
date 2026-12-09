-- The events stream reads from a cursor in (xid, id) order, below the safe horizon (design 10.9;
-- packages/events QUESTIONS.md Q1, Q11). Without this index every edge copy's read, once a second and
-- on every wake-up, scans the table's 24 hours of events.
CREATE INDEX events_xid_id ON events (xid, id);
