-- Synthetic rows for the frozen Stable 0.1.808 dump. No external credentials or live work.
set search_path = public;
insert into personal_remote_access (singleton_key,generation,mode) values ('personal',0,'off');
do $$
declare
  deployment text := 'dep_' || gen_random_uuid();
  owner_id text := 'usr_' || gen_random_uuid();
  principal text := 'pri_' || gen_random_uuid();
  computer text := 'rnr_' || gen_random_uuid();
  env text := 'env_' || gen_random_uuid();
  harness text := 'hin_' || gen_random_uuid();
  schedule_id text := 'trg_' || gen_random_uuid();
  revision text := 'trv_' || gen_random_uuid();
  task text := 'thr_' || gen_random_uuid();
begin
  insert into deployments (id,singleton_key,active_host_instance_id,canonical_origin,lifecycle,deployment_shape)
    values (deployment,'primary','hst_' || gen_random_uuid(),'https://trial.invalid','active','{"kind":"personal"}');
  insert into users (id,display_name,email,email_verified) values (owner_id,'Alex','alex@example.invalid',true);
  insert into client_sync_state (deployment_id,ready) values (deployment,true);
  insert into runners (id,owner_kind,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,
                       capabilities,allowed_modules,module_descriptors,connection_generation)
    values (computer,'deployment','Computer','main','test','test','test','[]','["agents"]','[]',1);
  insert into devices (id,deployment_id,owner_kind,name,kind,access_policy,access_policy_revision)
    values (computer,deployment,'deployment','Computer','home',
      '{"use":true,"apps":true,"reach":"owner","rules":{"kept":{"browser":true,"runTasks":true,"forwarding":false},"preset":"ask"},
        "agents":true,"shares":[{"mode":"read-write","path":"/home/opensteer/Opensteer"}],"browser":true,"commands":true,"forwarding":true}',1);
  insert into device_drivers (device_id,role,runner_id) values (computer,'self',computer);
  insert into execution_environments (id,name,kind,runner_id,capabilities) values (env,'Computer','main',computer,'[]');
  insert into principals (id,kind,user_id,display_name) values
    ('pri_00000000-0000-4000-8000-000000000001','system',null,'Opensteer'), (principal,'user',owner_id,'Alex');
  insert into personal_settings (singleton_key,owner_id,agent_home_computer_id,agent_home_path,quiet_task_days,execution_preferences)
    values ('personal',owner_id,computer,'/home/opensteer/Opensteer',0,
            '{"history":[],"favorites":[],"accessMode":"full-access","hiddenModels":[]}');
  insert into harness_instances (id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values (harness,env,'codex','Codex','{}',1,'ready',true,true,'native');
  insert into threads (id,lineage_root_thread_id,purpose,title,icon_source,color,environment_id,
                       harness_instance_id,model_selection,created_by,created_by_principal_id,next_message_sequence)
    values (task,task,'task','Old task','default','blue',env,harness,
            '{"providerId":"openai","modelId":"fixture","options":{}}',owner_id,principal,101);
  insert into messages (id,thread_id,sequence,kind,actor_principal_id,author,content)
    select 'msg_' || gen_random_uuid(),task,i,'input',principal,
      jsonb_build_object('kind','human','userId',owner_id,'principalId',principal,'displayName','Alex'),
      jsonb_build_array(jsonb_build_object('type','text','text','Before update ' || i))
    from generate_series(1,100) i;
  -- Due once during the update. No Runner is present to execute it.
  insert into triggers (id,anchor_thread_id,created_by,idempotency_key,request_fingerprint,
                        name,kind,status,current_revision_id,next_fire_at)
    values (schedule_id,task,owner_id,'trial','trial','Morning notes','schedule','active',revision,
            date_trunc('minute',now()));
  insert into trigger_revisions (id,trigger_id,ordinal,source,script,created_by)
    values (revision,schedule_id,1,
            jsonb_build_object('kind','schedule','schedule',jsonb_build_object('kind','cron','timezone','UTC',
              'expression',to_char(now() at time zone 'UTC','MI HH24') || ' * * *')),
            '{"interpreter":null,"text":"echo hello"}',owner_id);
end $$;
