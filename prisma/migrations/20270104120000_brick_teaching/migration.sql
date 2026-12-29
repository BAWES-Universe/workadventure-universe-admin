-- Only new tables, preserving both the existing Skills service and the previous Orbit release.
SET lock_timeout = '5s';

CREATE TABLE brick_teaching_requests (
  id text PRIMARY KEY,
  learner_id text NOT NULL REFERENCES bots(id) ON DELETE CASCADE ON UPDATE CASCADE,
  event_hash text NOT NULL,
  topic text NOT NULL,
  question text NOT NULL,
  state text NOT NULL DEFAULT 'offer',
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  started_at timestamp(3),
  draft_id text,
  dismissed boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX brick_teaching_requests_draft_id_key ON brick_teaching_requests(draft_id);
CREATE UNIQUE INDEX brick_teaching_requests_learner_id_event_hash_key ON brick_teaching_requests(learner_id, event_hash);
CREATE INDEX brick_teaching_requests_learner_id_dismissed_idx ON brick_teaching_requests(learner_id, dismissed);

CREATE TABLE brick_teaching_invites (
  id text PRIMARY KEY,
  request_id text NOT NULL REFERENCES brick_teaching_requests(id) ON DELETE CASCADE ON UPDATE CASCADE,
  teacher_id text REFERENCES bots(id) ON DELETE SET NULL ON UPDATE CASCADE,
  person_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  skill_id text NOT NULL,
  starts_at timestamp(3) NOT NULL,
  ends_at timestamp(3) NOT NULL,
  asked_at timestamp(3),
  answer text,
  review text,
  digest text,
  public_name text,
  dismissed boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX brick_teaching_invites_request_id_person_id_key ON brick_teaching_invites(request_id, person_id);
CREATE INDEX brick_teaching_invites_teacher_id_dismissed_idx ON brick_teaching_invites(teacher_id, dismissed);
CREATE INDEX brick_teaching_invites_person_id_asked_at_idx ON brick_teaching_invites(person_id, asked_at);

CREATE TABLE brick_teaching_mutes (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE
);
RESET lock_timeout;
