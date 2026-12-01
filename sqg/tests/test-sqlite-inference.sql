-- How SQLite result types and nullability are inferred beyond the declared
-- column types: outer joins, CAST, and `:result=` sharing.

-- MIGRATE 1
create table customers (id integer primary key, email text not null);
create table conversations (
    id integer primary key,
    customer_id integer references customers(id),
    stage text not null
);
create table messages (id integer primary key, conversation_id integer not null);
create virtual table search_index using fts5 (conversation_id unindexed, body);
create view conversation_streams as
select c.id, case when c.stage = 'proposed' then 'approve' else c.stage end as stream
from conversations c;

-- TESTDATA
insert into customers (id, email) values (1, 'ann@example.com');
insert into conversations (id, customer_id, stage) values (1, 1, 'open'), (2, null, 'proposed');
insert into messages (conversation_id) values (1), (1);
insert into search_index (conversation_id, body) values (1, 'refund please');

-- Columns from the nullable side of a LEFT JOIN can be NULL even when the
-- table declares them NOT NULL: customer_email is `string | null`.
-- QUERY leftJoin
select c.id, cu.email as customer_email
from conversations c left join customers cu on cu.id = c.customer_id;

-- A WHERE that rejects NULLs turns the LEFT JOIN into an inner join:
-- customer_email is `string` again.
-- QUERY leftJoinFiltered
@set email = 'ann@example.com'
select c.id, cu.email as customer_email
from conversations c left join customers cu on cu.id = c.customer_id
where cu.email = ${email};

-- LEFT JOIN on a subquery and on the same table twice. Nullability is per table,
-- so the columns of c are nullable like those of n; `stage` is annotated.
/* QUERY leftJoinLatest
  result:
    stage: not null
*/
select c.id, c.stage, m.id as latest_message_id, n.stage as next_stage
from conversations c
left join messages m on m.id = (select max(id) from messages where conversation_id = c.id)
left join conversations n on n.id = c.id + 1;

-- FTS5 columns and CASE expressions have no declared type. With no matching
-- rows the sampled type is unknown; an explicit CAST fixes the type without
-- depending on the data.
-- QUERY ftsPluck :pluck
@set q = 'nothing'
select distinct cast(conversation_id as integer) from search_index where search_index match ${q};

-- Identical select lists that share a `:result=` name share one row type. The
-- first query has no matching rows, the second does; nullability is widened
-- to what both can return.
-- QUERY streamRows :result=StreamRow
@set stream = 'nothing'
select c.id, cast(s.stream as text) as stream
from conversations c join conversation_streams s on s.id = c.id
where s.stream = ${stream};

-- QUERY streamRowsByIds :result=StreamRow
@set ids = '[1, 2]'
select c.id, cast(s.stream as text) as stream
from conversations c join conversation_streams s on s.id = c.id
where c.id in (select value from json_each(${ids}));

-- Columns from both sides of a LEFT JOIN. Sorting and grouping pass the rows
-- through other cursors, and aliases must not hide the declared nullability.
-- QUERY leftJoinSorted
select c.id, c.stage, c.customer_id as customer, cu.id as cid, cu.email as customer_email
from conversations c left join customers cu on cu.id = c.customer_id
order by c.stage desc, c.id;

-- QUERY leftJoinGrouped
select c.id, c.stage, cu.email
from conversations c
join messages m on m.conversation_id = c.id
left join customers cu on cu.id = c.customer_id
group by c.id
order by count(*) desc, c.id;

-- No index on the join column: SQLite would build an automatic one.
-- QUERY leftJoinUnindexed
select cu.email, c.stage from customers cu left join conversations c on c.customer_id = cu.id;

-- QUERY rightJoin
select c.stage, cu.email from customers cu right join conversations c on c.customer_id = cu.id;

-- QUERY fullJoin
select c.stage, cu.email from customers cu full join conversations c on c.customer_id = cu.id;

-- The outer join is on a materialized subquery, which names no table: every
-- table column is nullable unless annotated.
/* QUERY leftJoinMaterialized
  result:
    email: not null
*/
select cu.email, x.stage
from customers cu
left join (select stage, id from conversations order by stage limit 5) x on x.id = cu.id;

-- Annotations state what cannot be inferred: type, nullability or both.
/* QUERY annotated
  result:
    n: integer not null
    first_stage: text
    label: text null
    customer: not null
    stage: null
*/
select count(*) as n, min(stage) as first_stage, json_extract(stage, '$') as label,
    customer_id as customer, stage
from conversations where stage = 'nothing' group by stage;
