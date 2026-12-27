-- Prototype isolated PostgreSQL schema. Never execute against an existing application DB.
-- No references to Redis or Creole and no DROP, overwrite, or destructive migration.
CREATE SCHEMA IF NOT EXISTS play_emergency_v1;
CREATE TABLE IF NOT EXISTS play_emergency_v1.rooms (
 id uuid PRIMARY KEY,
 namespace text NOT NULL CHECK(namespace IN ('neon-normal-v1','neon-beta-v1')),
 code text NOT NULL CHECK(code ~ '^[1-9][0-9]{3}$'),
 access_hash text NOT NULL CHECK(access_hash ~ '^[0-9a-f]{64}$'),
 host_hash text NOT NULL CHECK(host_hash ~ '^[0-9a-f]{64}$'),
 status text NOT NULL CHECK(status IN ('reserved','active','started')),
 version integer NOT NULL DEFAULT 0 CHECK(version >= 0),
 state jsonb,
 created_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 CHECK(expires_at >= created_at),
 CHECK((status = 'started' AND state IS NOT NULL AND version > 0) OR (status <> 'started' AND state IS NULL AND version = 0)),
 UNIQUE(namespace,code,id)
);
-- Slot points to the current room. Reusing an expired code changes only this pointer;
-- the expired room row is retained. A code is unique only within its explicit namespace.
CREATE TABLE IF NOT EXISTS play_emergency_v1.slots (
 namespace text NOT NULL,
 code text NOT NULL,
 room_id uuid NOT NULL,
 PRIMARY KEY(namespace,code),
 FOREIGN KEY(namespace,code,room_id) REFERENCES play_emergency_v1.rooms(namespace,code,id)
);
CREATE TABLE IF NOT EXISTS play_emergency_v1.request_replays (
 namespace text NOT NULL CHECK(namespace IN ('neon-normal-v1','neon-beta-v1')),
 subject_hash text NOT NULL CHECK(subject_hash ~ '^[0-9a-f]{64}$'),
 request_id text NOT NULL CHECK(request_id ~ '^[0-9a-zA-Z_-]{16,96}$'),
 encrypted_response text NOT NULL,
 expires_at timestamptz NOT NULL,
 PRIMARY KEY(namespace,subject_hash,request_id)
);
CREATE TABLE IF NOT EXISTS play_emergency_v1.rate_buckets (
 namespace text NOT NULL CHECK(namespace IN ('neon-normal-v1','neon-beta-v1')),
 subject_hash text NOT NULL,
 minute_bucket bigint NOT NULL,
 count integer NOT NULL CHECK(count > 0),
 PRIMARY KEY(namespace,subject_hash,minute_bucket)
);
CREATE TABLE IF NOT EXISTS play_emergency_v1.participants (
 room_id uuid NOT NULL REFERENCES play_emergency_v1.rooms(id),
 participant_id text NOT NULL CHECK(participant_id ~ '^p_[a-zA-Z0-9_-]{24,96}$'),
 reconnect_hash text NOT NULL CHECK(reconnect_hash ~ '^[0-9a-f]{64}$'),
 expires_at timestamptz NOT NULL,
 PRIMARY KEY(room_id,participant_id)
);
CREATE INDEX IF NOT EXISTS emergency_room_expiry ON play_emergency_v1.rooms(expires_at);
CREATE INDEX IF NOT EXISTS emergency_replay_expiry ON play_emergency_v1.request_replays(expires_at);
-- No automatic TTL deletion (expiry enforced on every access). Production retention policy
-- and a separately approved purge will be required; prototype retains all records.
