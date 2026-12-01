-- `:result=Name` in the TypeScript generators: one exported row type, shared by
-- every query of the same shape.

-- MIGRATE 1
create table games (id integer primary key, title text not null, rating double);

-- TESTDATA
insert into games (id, title, rating) values (1, 'Chess', 4.5);

-- QUERY browseGames :result=GameRow
select id, title, rating from games order by title;

-- Same shape, no modifier: shares GameRow.
-- QUERY gameById :one
@set id = 1
select id, title, rating from games where id = ${id};

-- Different shape: stays inline.
-- QUERY titles
select title from games;

-- QUERY allIds :pluck
select id from games;
