export const multiMacScreenDriversMigrationName = "0137_multi_mac_iphone_screen_drivers";

export const MULTI_MAC_SCREEN_DRIVERS_SQL = `
alter table devices add column if not exists screen_identity_hash text;
alter table device_drivers drop constraint if exists device_drivers_pkey;
alter table device_drivers add primary key (device_id, role, runner_id);
create unique index if not exists device_drivers_self_device on device_drivers(device_id) where role = 'self';
create unique index if not exists device_drivers_device_generation on device_drivers(device_id, role, generation);
`;
