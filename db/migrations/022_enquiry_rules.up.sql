-- 022 Enquiries are lost only after the event date or when the customer says so in set phrases
-- ("I am not interested anymore", "please don't message"): the bot no longer decides it with a tool.
-- The event date is required before photos and prices. All of it is editable in AI Agent -> Behaviour.

DELETE FROM ai_tools WHERE name = 'mark_lead_lost';

UPDATE ai_tools SET
  description = CASE WHEN description = default_description THEN x.descr ELSE description END,
  default_description = x.descr
FROM (VALUES ('update_lead',
  'Save what you learn about the event as soon as the customer says it: event date (ask it first), occasion, theme, venue, budget. Call it again whenever a detail changes.'
)) AS x(name, descr)
WHERE ai_tools.name = x.name;

-- Existing settings win (an admin may have set them already).
UPDATE ai_agent_config SET settings = '{"require_event_date": true, "lost_keywords": ["not interested anymore", "not interested any more", "no longer interested", "i am not interested", "im not interested", "we are not interested", "already booked", "booked somewhere else", "booked elsewhere", "got it done"], "do_not_message_keywords": ["dont message", "do not message", "dont text", "do not text", "stop messaging", "dont contact", "do not contact", "dont disturb", "do not disturb"]}'::jsonb || settings;
