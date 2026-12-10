-- migrate:up
CREATE TABLE live_posts (
    channel TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    snapshot TEXT NOT NULL,
    next_attempt INTEGER DEFAULT 0,
    PRIMARY KEY (channel, message_id)
);

-- migrate:down
DROP TABLE live_posts;
