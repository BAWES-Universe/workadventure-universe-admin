-- A rich 3D game ran out of time on both tries and got a card with only its title, or no picture at all. Orbit now pictures such a
-- game in time, so those get their two tries again. The quarter of an hour leaves the Orbit that is being replaced no time to spend them.
UPDATE preview_jobs j SET state='waiting',tries=0,lease=NULL,lease_until=NULL,not_before=now()+interval '15 minutes'
WHERE j.kind='still' AND j.method=3 AND j.state IN ('done','rest') AND (
  j.state='rest'
  OR EXISTS(SELECT 1 FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id WHERE v.id=j.target AND v.blank AND a.kind='app')
  -- A team's copy does not say whether its card is a title
  OR EXISTS(SELECT 1 FROM library_item_versions l JOIN library_items i ON i.id=l.item_id WHERE l.id=j.target AND i.kind='app')
);
