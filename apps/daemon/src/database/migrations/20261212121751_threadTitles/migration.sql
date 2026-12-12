-- Look up only the first prompt per unnamed thread via the session/sequence index.
WITH prompts AS MATERIALIZED (
  SELECT s.id, (
    SELECT CASE WHEN json_valid(e.payload) THEN
      CASE WHEN json_type(e.payload, '$.text') = 'text' THEN substr(ltrim(json_extract(e.payload, '$.text'), char(9,10,13,32)), 1, 160) END
    END
    FROM sessionEvent e
    WHERE e.sessionId = s.id AND e.type = 'user.message'
    ORDER BY e.sequence LIMIT 1
  ) AS body
  FROM agentSession s WHERE s.title IS NULL
), lines AS (
  SELECT id, replace(trim(body, char(9,10,13,32)), char(13), char(10)) AS line
  FROM prompts
), titles AS (
  SELECT id, trim(replace(substr(line, 1, instr(line || char(10), char(10)) - 1), char(9), ' ')) AS label
  FROM lines
)
UPDATE agentSession
SET title = CASE WHEN length(label) > 72 THEN substr(label, 1, 71) || '…' ELSE label END
FROM titles
WHERE agentSession.id = titles.id AND agentSession.title IS NULL
  AND label <> '' AND label NOT LIKE 'You lead an Octopus team.%';
