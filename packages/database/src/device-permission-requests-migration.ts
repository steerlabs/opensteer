import { sql, type Kysely } from "kysely";

export const devicePermissionRequestsMigrationName = "0232_device_permission_requests";

/**
 * Full Disk Access for files and commands was a Request kind of its own, beside the one every other
 * device permission is asked with. Each is now that one, waiting or answered, so a task that asked
 * before the upgrade is still answered by the device turning it on. Its line in the task names the
 * kind too, and a device that kept the old one reads its tasks again.
 *
 * A waiting Request also carried a button that opened System Settings on whichever device showed
 * it. Turning a permission on is the device's own guide now, so no Request carries that button.
 *
 * What a Mac last said of Full Disk Access was true when either Opensteer or its Apple Data app had
 * it, and a Request must not be answered by the other app's. It is not known until the Mac says
 * again, which it does as it connects.
 */
export async function applyDevicePermissionRequests(database: Kysely<unknown>): Promise<void> {
  await sql`
    update requests set kind = 'person.question', required_actor = 'owner',
      payload = '{"kind":"person.question"}'::jsonb,
      presentation = jsonb_strip_nulls(jsonb_build_object(
        'kind', 'external',
        'subject', jsonb_build_object('kind', 'device.needs', 'id', payload->>'machineId'),
        'title', 'Full Disk Access is off on ' || left(payload->>'machineName', 120),
        'detail', nullif(payload->>'reason', ''))),
      settlement = jsonb_build_object(
        'mode', 'device-report', 'subjectKind', 'device-needs',
        'deviceId', payload->>'machineId', 'deviceName', left(payload->>'machineName', 120),
        'needs', jsonb_build_array(jsonb_build_object(
          'kind', 'os-permission', 'deviceId', payload->>'machineId',
          'deviceName', left(payload->>'machineName', 120),
          'permission', 'full-disk-access', 'state', 'denied', 'settledOn', 'device')),
        'needsKey', 'os:' || (payload->>'machineId') || ':full-disk-access')
      where kind = 'machine.full-disk-access';
    update requests set settlement = settlement - 'externalAction'
      where settlement#>>'{externalAction,kind}' in ('open-system-settings', 'restart-app');
    update transcript_items set view = jsonb_set(view, '{requestKind}', '"person.question"')
      where kind = 'request' and view->>'requestKind' = 'machine.full-disk-access';
    update devices set facts = facts #- '{permissions,full-disk-access}'
      where facts->'permissions' ? 'full-disk-access';
    update client_sync_state set epoch = gen_random_uuid()
  `.execute(database);
}
