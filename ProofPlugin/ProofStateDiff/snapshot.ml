(** Printable proof state; a null proof differs from an open proof with no goals. *)

type t = Protocol.PpProofState.t option

let hypothesis_to_json (hypothesis : Protocol.PpProofState.hypothesis) =
  `Assoc ["names", `List (List.map (fun name -> `String name) hypothesis.ids);
          "type", `String hypothesis._type;
          "body", (match hypothesis.body with None -> `Null | Some s -> `String s)]

let goal_to_json (goal : Protocol.PpProofState.goal) =
  `Assoc ["id", `Int goal.id;
          "name", (match goal.name with None -> `Null | Some s -> `String s);
          "goal", `String goal.goal;
          "hypotheses", `List (List.map hypothesis_to_json goal.hypotheses)]

let groups (proof : Protocol.PpProofState.t) =
  ["goals", proof.goals; "unfocusedGoals", proof.unfocusedGoals;
   "shelvedGoals", proof.shelvedGoals; "givenUpGoals", proof.givenUpGoals]

let to_json proof =
  `Assoc ["proof", (match proof with
    | None -> `Null
    | Some proof -> `Assoc (List.map
        (fun (name, goals) -> name, `List (List.map goal_to_json goals)) (groups proof)))]

let of_sentence (sentence : Dm.Document.sentence) =
  match sentence.checked with
  | Some (Dm.Types.Success (Some state)) -> Some (Protocol.PpProofState.get_proof state)
  | Some (Dm.Types.Success None) ->
      Proof_runtime.Errors.raise_error "STATE_UNAVAILABLE" "Sentence was checked without a local execution state."
  | Some (Dm.Types.Failure _) | None -> None
