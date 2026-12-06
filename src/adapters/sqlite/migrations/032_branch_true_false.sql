DROP TRIGGER nodes_no_update;
DROP TRIGGER ports_no_update;
DROP TRIGGER wires_no_update;

UPDATE ports
   SET name = CASE name WHEN 'yes' THEN 'true' ELSE 'false' END
 WHERE name IN ('yes', 'no')
   AND direction = 'out'
   AND EXISTS (SELECT 1 FROM nodes
                WHERE nodes.flow_id = ports.flow_id
                  AND nodes.version = ports.version
                  AND nodes.id = ports.node_id
                  AND nodes.type = 'branch');

UPDATE wires
   SET from_port = CASE from_port WHEN 'yes' THEN 'true' ELSE 'false' END
 WHERE from_port IN ('yes', 'no')
   AND EXISTS (SELECT 1 FROM nodes
                WHERE nodes.flow_id = wires.flow_id
                  AND nodes.version = wires.version
                  AND nodes.id = wires.from_node
                  AND nodes.type = 'branch');

UPDATE nodes
   SET settings = json_set(settings, '$.produces', json((
         SELECT json_group_array(json_remove(
                  CASE WHEN json_type(row.value, '$.noIf') IS NULL THEN row.value
                       ELSE json_set(row.value, '$.falseIf', json_extract(row.value, '$.noIf')) END,
                  '$.yesIf', '$.noIf') ORDER BY row.key)
           FROM (SELECT key,
                        CASE WHEN json_type(value, '$.yesIf') IS NULL THEN json(value)
                             ELSE json_set(value, '$.trueIf', json_extract(value, '$.yesIf')) END
                          AS value
                   FROM json_each(nodes.settings, '$.produces')) AS row)))
 WHERE type = 'agent'
   AND EXISTS (SELECT 1 FROM json_each(nodes.settings, '$.produces')
                WHERE json_type(value, '$.yesIf') IS NOT NULL
                   OR json_type(value, '$.noIf') IS NOT NULL);

UPDATE nodes
   SET settings = json_remove(settings, '$.shared')
 WHERE type = 'branch'
   AND json_type(settings, '$.shared') IS NOT NULL;

CREATE TRIGGER nodes_no_update BEFORE UPDATE ON nodes
BEGIN
  SELECT RAISE(ABORT, 'saved flow versions are locked');
END;

CREATE TRIGGER ports_no_update BEFORE UPDATE ON ports
BEGIN
  SELECT RAISE(ABORT, 'saved flow versions are locked');
END;

CREATE TRIGGER wires_no_update BEFORE UPDATE ON wires
BEGIN
  SELECT RAISE(ABORT, 'saved flow versions are locked');
END;
