(** Structural changes between adjacent snapshots; removed goals do not imply solved goals. *)

module IntMap = Map.Make (Int)
module StringMap = Map.Make (String)

type entry = { goal : Protocol.PpProofState.goal; locations : string list }

let entries proof =
  match proof with
  | None -> IntMap.empty
  | Some proof -> List.fold_left (fun map (location, goals) ->
      List.fold_left (fun map (goal : Protocol.PpProofState.goal) ->
        IntMap.update goal.id (function
          | None -> Some {goal; locations = [location]}
          | Some entry -> Some {entry with locations = entry.locations @ [location]}) map
      ) map goals
    ) IntMap.empty (Snapshot.groups proof)

let strings values = `List (List.map (fun s -> `String s) values)

let entry_to_json entry =
  match Snapshot.goal_to_json entry.goal with
  | `Assoc fields -> `Assoc (fields @ ["locations", strings entry.locations])
  | _ -> assert false

let hypotheses (goal : Protocol.PpProofState.goal) =
  List.concat_map (fun (hyp : Protocol.PpProofState.hypothesis) ->
    List.map (fun name -> name, (hyp._type, hyp.body)) hyp.ids) goal.hypotheses

let hypothesis_to_json (name, (typ, body)) =
  `Assoc ["name", `String name; "type", `String typ;
          "body", (match body with None -> `Null | Some s -> `String s)]

let change before after = `Assoc ["before", before; "after", after]

let hypothesis_changes old_goal new_goal =
  let old_hyps = hypotheses old_goal and new_hyps = hypotheses new_goal in
  let old_map = StringMap.of_seq (List.to_seq old_hyps)
  and new_map = StringMap.of_seq (List.to_seq new_hyps) in
  let added = List.filter (fun (name, _) -> not (StringMap.mem name old_map)) new_hyps in
  let removed = List.filter (fun (name, _) -> not (StringMap.mem name new_map)) old_hyps in
  let updated = List.filter_map (fun (name, value) ->
    match StringMap.find_opt name old_map with
    | Some previous when previous <> value ->
        Some (change (hypothesis_to_json (name, previous)) (hypothesis_to_json (name, value)))
    | _ -> None) new_hyps in
  `Assoc ["added", `List (List.map hypothesis_to_json added);
          "removed", `List (List.map hypothesis_to_json removed);
          "updated", `List updated;
          "orderAfter", strings (List.map fst new_hyps)]

let updated_entry before after =
  let fields = ref ["id", `Int after.goal.id] in
  let add name old_value new_value =
    if old_value <> new_value then fields := !fields @ [name, change old_value new_value] in
  let optional_string = function None -> `Null | Some s -> `String s in
  add "name" (optional_string before.goal.name) (optional_string after.goal.name);
  add "goal" (`String before.goal.goal) (`String after.goal.goal);
  add "locations" (strings before.locations) (strings after.locations);
  if hypotheses before.goal <> hypotheses after.goal then
    fields := !fields @ ["hypotheses", hypothesis_changes before.goal after.goal];
  if List.length !fields = 1 then None else Some (`Assoc !fields)

let order proof = match proof with
  | None -> `Null
  | Some proof -> `Assoc (List.map (fun (name, goals) ->
      name, `List (List.map (fun (goal : Protocol.PpProofState.goal) -> `Int goal.id) goals))
      (Snapshot.groups proof))

let between before after =
  let old_entries = entries before and new_entries = entries after in
  let added = IntMap.filter (fun id _ -> not (IntMap.mem id old_entries)) new_entries
  and removed = IntMap.filter (fun id _ -> not (IntMap.mem id new_entries)) old_entries in
  let updated = IntMap.bindings new_entries |> List.filter_map (fun (id, entry) ->
    Stdlib.Option.bind (IntMap.find_opt id old_entries) (fun previous -> updated_entry previous entry)) in
  let values map = `List (List.map (fun (_, entry) -> entry_to_json entry) (IntMap.bindings map)) in
  `Assoc ["proofOpened", `Bool (before = None && after <> None);
          "proofClosed", `Bool (before <> None && after = None);
          "added", values added; "removed", values removed; "updated", `List updated;
          "orderAfter", order after]
