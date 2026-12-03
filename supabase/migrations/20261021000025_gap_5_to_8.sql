-- Sends on one account 5 to 8 minutes apart (21 Oct), instead of 10 to 20.
update settings set value = '[300, 480]'::jsonb where key = 'gap_seconds';
