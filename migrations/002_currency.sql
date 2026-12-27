-- Amounts keep the currency they were entered in, plus the converted value and the rate used.
ALTER TABLE members ADD COLUMN currency char(3) NOT NULL DEFAULT 'INR';

ALTER TABLE referrals
  ADD COLUMN expected_currency char(3),
  ADD COLUMN expected_base_amount numeric(16,3),
  ADD COLUMN expected_fx_rate numeric(20,10),
  ADD COLUMN expected_fx_date date;
ALTER TABLE referrals ALTER COLUMN expected_value TYPE numeric(16,3);
-- Must run before the circle currency changes: it records what old values were entered in
UPDATE referrals r SET expected_currency = c.currency FROM circles c WHERE c.id = r.circle_id AND r.expected_value IS NOT NULL;

ALTER TABLE thanksgiving_notes
  ADD COLUMN base_amount numeric(16,3),
  ADD COLUMN base_currency char(3),
  ADD COLUMN fx_rate numeric(20,10),
  ADD COLUMN fx_date date,
  ADD COLUMN fx_source text;
ALTER TABLE thanksgiving_notes ALTER COLUMN amount TYPE numeric(16,3);

ALTER TABLE circles ALTER COLUMN currency SET DEFAULT 'INR';
UPDATE circles SET currency = 'INR';
