-- Every change is announced on the "rifa" channel (delivered on commit), whichever process made it.
-- The API turns these into "this topic changed" messages for the people who may see it. No record data is sent.
CREATE FUNCTION rifa_announce() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e json;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'referrals' THEN e := json_build_object('topic', 'referrals', 'circle', NEW.circle_id, 'users', json_build_array(NEW.referrer_id, NEW.receiver_id));
    WHEN 'thanksgiving_notes' THEN e := json_build_object('topic', 'notes', 'circle', NEW.circle_id, 'users', json_build_array(NEW.sender_id), 'note', NEW.id);
    WHEN 'circle_members' THEN e := json_build_object('topic', 'members', 'circle', NEW.circle_id, 'users', json_build_array(NEW.member_id));
    WHEN 'circles' THEN e := json_build_object('topic', 'members', 'circle', NEW.id);
    WHEN 'members' THEN e := json_build_object('topic', 'members', 'member', NEW.id);
    WHEN 'notifications' THEN e := json_build_object('topic', 'notifications', 'users', json_build_array(NEW.member_id));
    WHEN 'audit_log' THEN e := json_build_object('topic', 'audit', 'circle', NEW.circle_id);
  END CASE;
  PERFORM pg_notify('rifa', e::text);
  RETURN NULL;
END $$;

CREATE TRIGGER announce AFTER INSERT OR UPDATE ON referrals FOR EACH ROW EXECUTE FUNCTION rifa_announce();
CREATE TRIGGER announce AFTER INSERT OR UPDATE ON thanksgiving_notes FOR EACH ROW EXECUTE FUNCTION rifa_announce();
CREATE TRIGGER announce AFTER INSERT OR UPDATE ON circle_members FOR EACH ROW EXECUTE FUNCTION rifa_announce();
CREATE TRIGGER announce AFTER INSERT OR UPDATE ON circles FOR EACH ROW EXECUTE FUNCTION rifa_announce();
CREATE TRIGGER announce AFTER INSERT OR UPDATE ON members FOR EACH ROW EXECUTE FUNCTION rifa_announce();
-- Not on delivery bookkeeping: only new and read notifications matter to the apps
CREATE TRIGGER announce AFTER INSERT OR UPDATE OF read_at ON notifications FOR EACH ROW EXECUTE FUNCTION rifa_announce();
CREATE TRIGGER announce AFTER INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION rifa_announce();
