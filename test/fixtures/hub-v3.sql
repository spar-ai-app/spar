ALTER TABLE messages ADD COLUMN parent_native_id TEXT;
ALTER TABLE conversation_segments ADD COLUMN current_leaf_native_id TEXT;
UPDATE messages SET parent_native_id = json_extract(raw_json, '$.parentUuid')
WHERE CASE WHEN json_valid(raw_json) THEN json_type(raw_json, '$.parentUuid') END = 'text' AND EXISTS (
  SELECT 1 FROM conversation_segments s JOIN provider_accounts a ON a.id = s.provider_account_id
  WHERE s.id = messages.segment_id AND a.provider = 'claude-code'
    AND s.native_id = json_extract(messages.raw_json, '$.sessionId')
    AND messages.native_id = json_extract(messages.raw_json, '$.uuid')
);
-- Claude Code sessions stay without a current leaf: they are logs, and /compact restarts parent chains.
