export const temporaryComputersMigrationName = "0145_temporary_computers";

/**
 * A temporary computer exists only while it is connected: the Home removes it, as the person
 * would, once its Runner has been gone past a grace. The enrollment says so when it is minted and
 * the Runner that redeems it carries the same word for its whole life; everything already
 * enrolled is permanent.
 */
export const TEMPORARY_COMPUTERS_SQL = `
alter table runner_enrollments add column if not exists ephemeral boolean not null default false;
alter table runners add column if not exists ephemeral boolean not null default false;
`;
