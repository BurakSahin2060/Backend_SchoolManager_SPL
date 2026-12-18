ALTER TABLE user_identities
  DROP CONSTRAINT user_identities_provider_check,
  ADD COLUMN password_hash text,
  ADD CONSTRAINT user_identities_provider_check CHECK (
    (provider IN ('microsoft','google') AND password_hash IS NULL)
    OR (provider = 'password' AND issuer = 'urn:school-manager:password'
        AND password_hash IS NOT NULL AND provider_subject = lower(btrim(provider_subject)))
  );

CREATE UNIQUE INDEX user_identities_one_password
  ON user_identities(user_id) WHERE provider = 'password';
