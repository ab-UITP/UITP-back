-- Расширения, необходимые схеме:
--  * citext  — регистронезависимые логины (USERS.login UNIQUE)
--  * uuid нативно: gen_random_uuid() встроен в PostgreSQL 13+
CREATE EXTENSION IF NOT EXISTS citext;
