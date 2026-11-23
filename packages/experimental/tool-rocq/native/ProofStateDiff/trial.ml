(** Executes the real prefix once, then a candidate, without interpreting the original suffix. *)
open Proof_runtime
module Stream = Gramlib.Stream

type failure = { phase : string; code : string; message : string; details : Yojson.Safe.t }

let run ?checkpoint ?at_prefix ?progress (options : Inspect.options) code =
  let {Inspect.source; project; line; column; max_events; check_cancelled; _} = options in
  let started = Unix.gettimeofday () in
  let eof = String.length source.text in
  let position, inline = match Source.cursor source ~line ~column with
    | In_line byte -> byte, false
    | Past_column byte -> byte, true
    | Past_line -> eof, false in
  let insertion = inline || position = eof in
  let prefix_source =
    if insertion && position < eof then Source.of_text source.path (Source.slice source 0 position)
    else source in
  let injections = Project.initialize project in
  Sys.catch_break true;
  Driver.configure ();
  let state = ref (Interpreter.initialize source injections) in
  let previous = ref (Protocol.PpProofState.get_proof !state) in
  let failure = ref None and records = ref [] and count = ref 0 in
  let closed_proof = ref None in
  let reusable = ref true in
  let messages = ref [] in
  let feeder = Dm.Log.feedback_add_feeder_on_Message (fun _route _span _doc level _loc _qf message ->
    if level <> Feedback.Debug then messages := Inspect.message_json source ~severity:(Inspect.severity level) ~loc:None message :: !messages) in
  Fun.protect ~finally:(fun () -> Feedback.del_feeder feeder) (fun () ->
    let step_budget () =
      check_cancelled ();
      incr count;
      if !count > max_events then Errors.raise_error "EVENT_LIMIT" "The trial exceeded --max-events." in
    let capture operation =
      try Ok (operation ()) with
      | Sys.Break as error -> raise error
      | Errors.Error _ as error -> raise error
      | error -> Error (Exninfo.capture error) in
    let error_json input captured first last =
      let exception_, info = captured in
      let range = match Loc.get_loc info with
        | Some loc -> let a, b = Loc.unloc loc in Source.bounded_range input a b
        | None -> Source.bounded_range input first last in
      Pp.string_of_ppcmds (CErrors.iprint_no_report (exception_, info)), range in
    let sentence input index first last =
      `Assoc ["index", `Int index; "text", `String (Source.slice input first last);
              "range", Source.range input first last] in
    let report phase event fields =
      Option.iter (fun emit -> emit (`Assoc (["schemaVersion", `Int 1; "operation", `String "trial-progress";
        "phase", `String phase; "event", `String event] @ fields ()))) progress in
    let candidate_start_position = ref None in
    let report_sentence phase event input index first last proof =
      report phase event (fun () ->
        let position = Source.position input first in
        ["index", `Int index; "position", position; "text", `String (Source.slice input first last);
         "candidateStart", Stdlib.Option.value ~default:`Null !candidate_start_position;
         "state", (match proof with None -> `Null | Some state -> Snapshot.to_json state)]) in
    let interpret input ~phase index first last ast =
      (if phase = "prefix" then match ast.CAst.v.Vernacexpr.expr with
       | Vernacexpr.VernacSynterp (Vernacexpr.VernacLoad _ | Vernacexpr.VernacExtraDependency _) -> reusable := false
       | _ -> ());
      messages := [];
      report_sentence phase "started" input index first last None;
      let closing =
        match phase, ast.CAst.v.control, ast.CAst.v.expr, !state.Vernacstate.interp.lemmas with
        | "candidate", [], Vernacexpr.VernacSynPure (Vernacexpr.VernacEndProof (Vernacexpr.Proved (_, None))), Some stack ->
            Some (Vernacstate.LemmaStack.with_top stack ~f:Declare.Proof.get_name |> Names.Id.to_string)
        | _ -> None in
      match capture (fun () -> Interpreter.execute !state ast) with
      | Ok after ->
          state := after;
          let snapshot = Protocol.PpProofState.get_proof after in
          closed_proof := (if snapshot = None then closing else None);
          if phase = "candidate" then records := `Assoc [
            "sentence", sentence input index first last; "status", `String "ok";
            "delta", Diff.between !previous snapshot; "diagnostics", `List (List.rev !messages)] :: !records;
          previous := snapshot;
          report_sentence phase "completed" input index first last
            (if phase = "candidate" then Some snapshot else None)
      | Error captured ->
          let message, _ = error_json input captured first last in
          let diagnostic = `Assoc ["severity", `String "error"; "message", `String message] in
          let diagnostics = diagnostic :: List.rev !messages in
          let value = sentence input index first last in
          failure := Some {phase; code = "EXECUTION_FAILED";
            message = (if phase = "prefix" then "The source prefix failed; the candidate was not executed."
              else "The candidate stopped at a failing sentence.");
            details = `Assoc ["sentence", value; "diagnostics", `List diagnostics]};
          if phase = "candidate" then records := `Assoc ["sentence", value;
            "status", `String "error"; "delta", `Null; "diagnostics", `List diagnostics] :: !records in
    let stream, parser = Interpreter.make_parser prefix_source 0 in
    let index = ref 0 in
    let rec locate () =
      step_budget ();
      let first = Stream.count stream in
      match capture (fun () -> Interpreter.next parser) with
      | Ok None ->
          if insertion || at_prefix <> None then
            let anchor = if inline then Source.range source position position else `Null in
            Some (position, anchor)
          else Errors.raise_error "NO_SENTENCE" "The requested position is in whitespace or a standalone comment, not a Rocq sentence."
      | Ok (Some ast) ->
          let a, b = Loc.unloc (Stdlib.Option.get ast.CAst.loc) in
          if not insertion && a <= position && (position < b || position = b && at_prefix = None) then
            Some (a, Source.range source a b)
          else if position < a then begin
            if at_prefix <> None then Some (position, `Null)
            else Errors.raise_error "NO_SENTENCE" "The requested position is in whitespace or a standalone comment, not a Rocq sentence."
          end
          else begin
            incr index;
            interpret source ~phase:"prefix" !index a b ast;
            if !failure <> None then None else locate ()
          end
      | Error captured ->
          let last = min (String.length prefix_source.text) (Stream.count stream) in
          if not insertion && first <= position && position <= last then
            Some (first, Source.bounded_range source first last)
          else begin
            let message, range = error_json prefix_source captured first last in
            failure := Some {phase = "prefix"; code = "PARSE_ERROR"; message; details = `Assoc ["range", range]};
            None
          end in
    report "prefix" "phase" (fun () -> []);
    let selected = locate () in
    let before = !previous in
    let prefix_done = Unix.gettimeofday () in
    let start, anchor = match selected with Some value -> value | None -> position, `Null in
    let complete ~started ~prefix_done code =
      let separator = if inline then " " else "\n" in
      let virtual_source = Source.of_text source.path (Source.slice source 0 start ^ separator ^ code ^ "\n") in
      let candidate_start = start + 1 in
      candidate_start_position := Some (Source.position virtual_source candidate_start);
      (match selected with
      | None -> ()
      | Some _ ->
          report "candidate" "phase" (fun () -> ["state", Snapshot.to_json before]);
          let stream, parser = Interpreter.make_parser virtual_source candidate_start in
          let rec execute () =
            step_budget ();
            let first = Stream.count stream in
            match capture (fun () -> Interpreter.next parser) with
            | Ok None -> ()
            | Ok (Some ast) ->
                let a, b = Loc.unloc (Stdlib.Option.get ast.CAst.loc) in
                incr index;
                interpret virtual_source ~phase:"candidate" !index a b ast;
                if !failure = None then execute ()
            | Error captured ->
                let message, range = error_json virtual_source captured first (Stream.count stream) in
                failure := Some {phase = "candidate"; code = "PARSE_ERROR"; message; details = `Assoc ["range", range]} in
          execute ());
      check_cancelled ();
      let finished = Unix.gettimeofday () in
      let fields = ["schemaVersion", `Int 1; "operation", `String "try";
        "status", `String (if !failure = None then "ok" else "error");
        "file", `String source.path; "sourceVersion", `String (Source.version source);
        "anchor", anchor; "candidateStart", Source.position virtual_source candidate_start;
        "initialState", Snapshot.to_json before;
        "state", (if !failure = None then Snapshot.to_json !previous else `Null);
        "lastSuccessfulState", Snapshot.to_json !previous;
        "changes", `List (List.rev !records);
        "timing", `Assoc ["prefixSeconds", `Float (prefix_done -. started);
                           "candidateSeconds", `Float (finished -. prefix_done);
                           "totalSeconds", `Float (finished -. started)]] in
      match !failure with
      | None ->
          let proof = match !closed_proof with None -> [] | Some name -> ["closedProof", `String name] in
          `Assoc (fields @ proof), 0
      | Some {phase; code; message; details} ->
          `Assoc (fields @ ["error", `Assoc ["code", `String code; "phase", `String phase;
            "message", `String message; "details", details]]), 3 in
    match at_prefix with
    | Some query ->
        (match !failure with
         | Some {code; message; details; _} -> Errors.raise_error ~details code message
         | None -> query !state)
    | None ->
        (match checkpoint with
         | None -> complete ~started ~prefix_done code
         | Some checkpoint -> checkpoint ~reusable:(!reusable && selected <> None) ~started ~prefix_done complete code))
