-- 22 Oct: every ready lead goes the same day, none waits for tomorrow. Up to 19 new per account (7 accounts = 133), still inside 45 a day per account.
update settings set value = '19'::jsonb where key = 'max_new_per_account';
update settings set value = '133'::jsonb where key = 'max_new_per_day';
