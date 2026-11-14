(** Pure diff cases keep goal identifiers fixed to exercise individual field changes. *)

open Proof_state_diff_core
open Yojson.Safe.Util

let hypothesis names typ body : Protocol.PpProofState.hypothesis =
  {ids = names; _type = typ; body}

let goal ?(name = None) ?(hypotheses = []) id conclusion : Protocol.PpProofState.goal =
  {id; name; hypotheses; goal = conclusion}

let proof ?(shelf = []) ?(background = []) goals : Snapshot.t =
  Some {goals; unfocusedGoals = background; shelvedGoals = shelf; givenUpGoals = []}

let field key json = member key json
let count key json = List.length (to_list (field key json))
let only key json = match to_list (field key json) with [value] -> value | _ -> assert false

let () =
  let first = goal 1 "P" in
  let opened = Diff.between None (proof ~background:[first] [first]) in
  assert (to_bool (field "proofOpened" opened));
  assert (count "added" opened = 1);
  assert (field "locations" (only "added" opened) = `List [`String "goals"; `String "unfocusedGoals"]);

  let before = goal ~hypotheses:[hypothesis ["H"; "K"] "P" None; hypothesis ["old"] "nat" (Some "0")] 1 "P" in
  let after = goal ~name:(Some "main")
      ~hypotheses:[hypothesis ["K"] "Q" None; hypothesis ["new"] "nat" (Some "1"); hypothesis ["H"] "P" (Some "term")] 1 "Q" in
  let changed = Diff.between (proof [before]) (proof ~shelf:[after] []) in
  assert (count "added" changed = 0 && count "removed" changed = 0);
  let update = only "updated" changed in
  assert (field "goal" update = `Assoc ["before", `String "P"; "after", `String "Q"]);
  assert (field "name" update = `Assoc ["before", `Null; "after", `String "main"]);
  assert (field "locations" update = `Assoc ["before", `List [`String "goals"]; "after", `List [`String "shelvedGoals"]]);
  let hyps = field "hypotheses" update in
  assert (field "name" (only "added" hyps) = `String "new");
  assert (field "name" (only "removed" hyps) = `String "old");
  assert (count "updated" hyps = 2);
  assert (field "orderAfter" hyps = `List [`String "K"; `String "new"; `String "H"]);

  let second = goal 2 "Q" in
  let reordered = Diff.between (proof [first; second]) (proof [second; first]) in
  assert (count "updated" reordered = 0);
  assert (field "goals" (field "orderAfter" reordered) = `List [`Int 2; `Int 1]);
  let regrouped = goal ~hypotheses:[hypothesis ["H"] "P" None; hypothesis ["K"] "P" None] 1 "P" in
  let compacted = goal ~hypotheses:[hypothesis ["H"; "K"] "P" None] 1 "P" in
  assert (count "updated" (Diff.between (proof [compacted]) (proof [regrouped])) = 0);

  let closed = Diff.between (proof [first]) None in
  assert (to_bool (field "proofClosed" closed));
  assert (count "removed" closed = 1);
  assert (field "orderAfter" closed = `Null);
  let empty_open_proof = Diff.between (proof [first]) (proof []) in
  assert (not (to_bool (field "proofClosed" empty_open_proof)));
  assert (field "orderAfter" empty_open_proof <> `Null);
  print_endline "Structural diff cases passed."
