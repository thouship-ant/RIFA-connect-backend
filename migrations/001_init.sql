CREATE TABLE members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  mobile text UNIQUE,
  email text UNIQUE,
  business text,
  category text,
  location text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  is_system_admin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (mobile IS NOT NULL OR email IS NOT NULL)
);

CREATE TABLE circles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'AED',
  rules jsonb NOT NULL DEFAULT '{"reminderDays":3,"duplicateWindowDays":90,"noteEditHours":48}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE circle_members (
  circle_id uuid NOT NULL REFERENCES circles,
  member_id uuid NOT NULL REFERENCES members,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','pending','active','removed')),
  joined_at timestamptz,
  PRIMARY KEY (circle_id, member_id)
);

CREATE TABLE contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES members,
  name text NOT NULL,
  mobile text,
  email text,
  consent_at timestamptz NOT NULL,
  deleted_at timestamptz
);

CREATE TABLE referrals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  circle_id uuid NOT NULL REFERENCES circles,
  referrer_id uuid NOT NULL REFERENCES members,
  receiver_id uuid NOT NULL REFERENCES members,
  type text NOT NULL CHECK (type IN ('inside','outside')),
  referred_member_id uuid REFERENCES members,
  contact_id uuid REFERENCES contacts,
  opportunity text NOT NULL CHECK (opportunity IN ('product','hotel_stay','service')),
  description text NOT NULL,
  expected_value numeric(14,2),
  expected_date date,
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high')),
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','accepted','in_progress','closed_won','closed_lost','declined')),
  decline_reason text,
  private_note text,
  reminded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (referrer_id <> receiver_id),
  CHECK ((type = 'inside' AND referred_member_id IS NOT NULL AND contact_id IS NULL)
      OR (type = 'outside' AND contact_id IS NOT NULL AND referred_member_id IS NULL))
);
CREATE INDEX ON referrals (circle_id, referrer_id, created_at);
CREATE INDEX ON referrals (circle_id, receiver_id, created_at);

CREATE TABLE referral_history (
  id bigserial PRIMARY KEY,
  referral_id uuid NOT NULL REFERENCES referrals,
  old_status text,
  new_status text NOT NULL,
  changed_by uuid NOT NULL REFERENCES members,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE thanksgiving_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  circle_id uuid NOT NULL REFERENCES circles,
  sender_id uuid NOT NULL REFERENCES members,
  referral_id uuid REFERENCES referrals,
  type text NOT NULL CHECK (type IN ('inside','outside')),
  business_kind text NOT NULL CHECK (business_kind IN ('new','repeat')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL,
  spent_on date NOT NULL,
  message text NOT NULL,
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','confirmed','disputed','void')),
  dispute_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON thanksgiving_notes (circle_id, sender_id, spent_on);

CREATE TABLE note_recipients (
  note_id uuid NOT NULL REFERENCES thanksgiving_notes,
  member_id uuid NOT NULL REFERENCES members,
  credit_role text NOT NULL CHECK (credit_role IN ('referrer','spender')),
  PRIMARY KEY (note_id, member_id, credit_role)
);
CREATE INDEX ON note_recipients (member_id);

CREATE TABLE attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  note_id uuid NOT NULL REFERENCES thanksgiving_notes,
  object_key text NOT NULL UNIQUE,
  content_type text NOT NULL,
  size integer NOT NULL
);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id uuid NOT NULL REFERENCES members,
  title text NOT NULL,
  body text NOT NULL,
  entity_type text,
  entity_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  delivered_at timestamptz,
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX ON notifications (member_id, created_at DESC);
CREATE INDEX ON notifications (created_at) WHERE delivered_at IS NULL;

CREATE TABLE device_tokens (
  token text PRIMARY KEY,
  member_id uuid NOT NULL REFERENCES members
);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  circle_id uuid REFERENCES circles,
  actor_id uuid REFERENCES members,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Outbox: rows the worker copies into Neo4j, written in the same transaction as the change.
CREATE TABLE graph_events (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('membership','referral','note')),
  circle_id uuid NOT NULL,
  entity_id uuid NOT NULL
);
