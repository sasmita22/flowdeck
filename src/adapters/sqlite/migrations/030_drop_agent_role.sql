CREATE TEMP TABLE gone_flows AS
  SELECT DISTINCT flow_id AS id FROM nodes
   WHERE type = 'agent' AND json_type(settings, '$.role') IS NOT NULL;

DROP TRIGGER wires_no_delete;
DROP TRIGGER ports_no_delete;
DROP TRIGGER nodes_no_delete;
DROP TRIGGER flow_versions_no_delete;

DELETE FROM wires WHERE flow_id IN (SELECT id FROM gone_flows);
DELETE FROM ports WHERE flow_id IN (SELECT id FROM gone_flows);
DELETE FROM nodes WHERE flow_id IN (SELECT id FROM gone_flows);
DELETE FROM flow_versions WHERE flow_id IN (SELECT id FROM gone_flows);
DELETE FROM flows WHERE id IN (SELECT id FROM gone_flows);

CREATE TRIGGER wires_no_delete BEFORE DELETE ON wires
BEGIN
  SELECT RAISE(ABORT, 'saved flow versions are locked');
END;

CREATE TRIGGER ports_no_delete BEFORE DELETE ON ports
BEGIN
  SELECT RAISE(ABORT, 'saved flow versions are locked');
END;

CREATE TRIGGER nodes_no_delete BEFORE DELETE ON nodes
BEGIN
  SELECT RAISE(ABORT, 'saved flow versions are locked');
END;

CREATE TRIGGER flow_versions_no_delete BEFORE DELETE ON flow_versions
BEGIN
  SELECT RAISE(ABORT, 'saved flow versions are locked');
END;

DROP TABLE gone_flows;
