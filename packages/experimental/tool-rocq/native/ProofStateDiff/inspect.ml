(** Locates a source sentence, checks its prefix, and exports trusted snapshots and changes. *)

open Proof_runtime

type changes = None_ | Sentence | Prefix

type options = {
  source : Source.t;
  project : Project.t;
  line : int;
  column : int;
  changes : changes;
  max_events : int;
  check_cancelled : unit -> unit;
}

let sentence_json source index (sentence : Dm.Document.sentence) =
  `Assoc ["index", `Int index;
          "text", `String (Source.slice source sentence.start sentence.stop);
          "range", Source.range source sentence.start sentence.stop]

let declaration source document (sentence : Dm.Document.sentence) =
  let belongs (element : Dm.Document.outline_element) =
    Stateid.equal element.id sentence.id ||
    List.exists (fun (step : Dm.Document.proof_step) -> Stateid.equal step.id sentence.id) element.proof in
  match List.find_opt belongs (Dm.Document.outline document) with
  | None -> `Null
  | Some element ->
      let opener = Dm.Document.get_sentence document element.id in
      `Assoc ["name", `String element.name;
              "text", `String element.statement;
              "range", (match opener with
                | None -> `Null
                | Some opener -> Source.range source opener.start opener.stop)]

let severity = function
  | Feedback.Error -> "error"
  | Feedback.Warning -> "warning"
  | Feedback.Notice -> "notice"
  | Feedback.Info -> "info"
  | Feedback.Debug -> "debug"

let message_json source ~severity ~loc message =
  let range = match loc with
    | None -> `Null
    | Some loc -> let first, last = Loc.unloc loc in Source.range source first last in
  `Assoc ["severity", `String severity; "message", `String (Pp.string_of_ppcmds message); "range", range]

let diagnostics source document (sentence : Dm.Document.sentence) =
  let feedback = List.map (fun (level, loc, _, message) ->
    message_json source ~severity:(severity level) ~loc message)
      (Dm.Document.feedback document sentence.id) in
  match sentence.checked with
  | Some (Dm.Types.Failure ((loc, message), _, _)) ->
      message_json source ~severity:"error" ~loc message :: feedback
  | _ -> feedback

let locate source position sentences =
  let contains (sentence : Dm.Document.sentence) = sentence.start <= position && position < sentence.stop in
  match List.find_opt (fun (_, sentence) -> contains sentence) sentences with
  | Some found -> found
  | None -> match List.find_opt (fun (_, (sentence : Dm.Document.sentence)) -> sentence.stop = position) sentences with
    | Some found -> found
    | None -> Errors.raise_error ~details:(Source.position source position)
        "NO_SENTENCE" "The requested position is in whitespace or a standalone comment, not a Rocq sentence."

let run options =
  let {source; project; line; column; changes; max_events; check_cancelled} = options in
  let position = Source.offset source ~line ~column in
  let injections = Project.initialize project in
  Sys.catch_break true;
  let driver = Driver.open_document ~check_cancelled ~max_events ~source ~injections in
  let document = Dm.DocumentManager.Internal.document driver.state in
  let sentences = Dm.Document.sentences_sorted_by_loc document |> List.mapi (fun i s -> i + 1, s) in
  let errors = Dm.Document.parse_errors document in
  let selected_error = List.find_opt (fun (error : Dm.Document.parsing_error) ->
    error.start <= position && position < error.stop) errors in
  (match selected_error with
   | None -> ()
   | Some error -> Errors.raise_error
       ~details:(Source.range source error.start error.stop) "PARSE_ERROR"
       (Pp.string_of_ppcmds (snd error.msg)));
  let target_index, target = locate source position sentences in
  (match List.find_opt (fun (error : Dm.Document.parsing_error) -> error.start < target.stop) errors with
   | None -> ()
   | Some error -> Errors.raise_error
       ~details:(Source.range source error.start error.stop) "PARSE_ERROR"
       (Pp.string_of_ppcmds (snd error.msg)));
  let driver = Driver.execute_to ~check_cancelled ~max_events driver target in
  check_cancelled ();
  let document = Dm.DocumentManager.Internal.document driver.state in
  let prefix = Dm.Document.sentences_sorted_by_loc document |> List.mapi (fun i s -> i + 1, s)
      |> List.filter (fun (index, _) -> index <= target_index) in
  let previous = ref None in
  let last_successful = ref 0 in
  let failed = ref None in
  let target_state = ref `Null in
  let target_before = ref None in
  let records = List.filter_map (fun (index, (sentence : Dm.Document.sentence)) ->
    if !failed <> None then None else
    let () = if index = target_index then target_before := Some !previous in
    let snapshot = Snapshot.of_sentence sentence in
    let status, delta = match snapshot with
      | Some after ->
          let delta = Diff.between !previous after in
          previous := after;
          last_successful := index;
          if index = target_index then target_state := Snapshot.to_json after;
          "ok", delta
      | None ->
          failed := Some (index, sentence);
          "error", `Null in
    let include_record = match changes with
      | None_ -> false
      | Sentence -> index = target_index
      | Prefix -> true in
    if not include_record then None else
    Some (`Assoc ["sentence", sentence_json source index sentence;
                  "status", `String status; "delta", delta;
                  "diagnostics", `List (diagnostics source document sentence)])
  ) prefix in
  let error = match !failed with
    | None -> []
    | Some (index, sentence) ->
        ["lastSuccessfulState", Snapshot.to_json !previous;
         "error", Errors.to_json {
          code = "EXECUTION_FAILED";
          message = "The file prefix failed to execute; the requested state is unavailable.";
          details = `Assoc ["sentence", sentence_json source index sentence;
                            "diagnostics", `List (diagnostics source document sentence)];
        }] in
  let fields = [
    "schemaVersion", `Int 1;
    "status", `String (if !failed = None then "ok" else "error");
    "file", `String source.path;
    "sourceVersion", `String (Source.version source);
    "toolchain", `Assoc ["coqRocq", `String Build_info.rocq_version; "ocaml", `String Build_info.ocaml_version];
    "project", Project.to_json project;
    "position", `Assoc ["line", `Int line; "column", `Int column; "encoding", `String "unicode-scalar"];
    "sentence", sentence_json source target_index target;
    "declaration", declaration source document target;
    "completedThrough", `Int !last_successful;
    "state", !target_state;
    "diagnostics", `List (diagnostics source document
      (Stdlib.Option.get (Dm.Document.get_sentence document target.id)));
  ] in
  let change_fields = match changes with
    | None_ -> []
    | Sentence -> ["initialState", (match !target_before with
        | None -> `Null | Some state -> Snapshot.to_json state); "changes", `List records]
    | Prefix -> ["initialState", Snapshot.to_json None; "changes", `List records] in
  `Assoc (fields @ change_fields @ error), (if !failed = None then 0 else 3)
