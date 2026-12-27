-- NULL means "not chosen": the default then follows the country code of the member's mobile number.
ALTER TABLE members ALTER COLUMN currency DROP NOT NULL;
ALTER TABLE members ALTER COLUMN currency DROP DEFAULT;
UPDATE members SET currency = NULL;
