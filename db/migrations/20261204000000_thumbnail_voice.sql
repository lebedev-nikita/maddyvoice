-- migrate:up
-- Where the episode's thumbnail quote is said: the recording holding it and the share of
-- that recording's transcript before it, from 0 to 1. The thumbnail shows that voice's
-- waveform played up to there. Unset for episodes titled earlier or a quote spanning voices.
ALTER TABLE episodes ADD COLUMN thumbnail_voice TEXT;
ALTER TABLE episodes ADD COLUMN thumbnail_at REAL;

-- migrate:down
ALTER TABLE episodes DROP COLUMN thumbnail_at;
ALTER TABLE episodes DROP COLUMN thumbnail_voice;
