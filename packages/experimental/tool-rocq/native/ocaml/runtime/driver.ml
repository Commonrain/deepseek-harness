(** Drives VsRocq events locally; proof delegation and error recovery continuation are disabled. *)

type t = { state : Dm.DocumentManager.state; events : Dm.DocumentManager.event Sel.Todo.t }

[%%if rocq = "8.18" || rocq = "8.19" || rocq = "8.20" || rocq = "9.0" || rocq = "9.1"]
let reject_parallel ~pstate:_ ~info:_ _ ~abstract:_ ~with_end_tac:_ =
  CErrors.user_err (Pp.str "The par: selector requires worker management and is unsupported by this one-shot proof tool.")
[%%else]
let reject_parallel ~pstate:_ ~info:_ _ ~abstract:_ =
  CErrors.user_err (Pp.str "The par: selector requires worker management and is unsupported by this one-shot proof tool.")
[%%endif]

let configure () =
  Dm.ExecutionManager.set_default_options ();
  ComTactic.set_par_implementation reject_parallel;
  Dm.CheckingManager.set_options {
    block_on_first_error = true;
    check_mode = Protocol.Settings.Mode.Manual;
    diff_mode = Protocol.Settings.Goals.Diff.Mode.Off;
    pp_mode = Protocol.Settings.Goals.PrettyPrint.String;
    point_interp_mode = Protocol.Settings.PointInterpretationMode.Cursor;
  }

(** Recurring feedback events stay registered. An idle queue finishes one finite operation. *)
let drain ~check_cancelled ~max_events driver =
  let rec loop count state events =
    check_cancelled ();
    if count >= max_events then
      Errors.raise_error "EVENT_LIMIT" "VsRocq exceeded --max-events; increase the limit for this file.";
    let ready, remaining = Sel.pop_timeout ~stop_after_being_idle_for:0.001 events in
    match ready with
    | None -> { state; events = remaining }
    | Some event ->
        let handled = Dm.DocumentManager.handle_event event state in
        let state = Stdlib.Option.value ~default:state handled.Dm.Types.state in
        let events = Sel.Todo.add remaining handled.Dm.Types.events in
        loop (count + 1) state events
  in
  loop 0 driver.state driver.events

let open_document ~check_cancelled ~max_events ~source ~injections =
  configure ();
  let initial = Vernacstate.freeze_full_state () in
  let state, events = Dm.DocumentManager.init initial ~opts:injections
      (Lsp.Types.DocumentUri.of_path source.Source.path) ~text:source.Source.text in
  let driver = drain ~check_cancelled ~max_events {state; events = Sel.Todo.add Sel.Todo.empty events} in
  if Dm.DocumentManager.is_parsing driver.state then
    Errors.raise_error "PARSING_INCOMPLETE" "VsRocq became idle before parsing finished.";
  driver

let execute_to ~check_cancelled ~max_events driver sentence =
  let document = Dm.DocumentManager.Internal.document driver.state in
  let position = (Dm.Document.range_of_id document sentence.Dm.Document.id).Lsp.Types.Range.end_ in
  let events = Dm.DocumentManager.interpret_to_position position in
  drain ~check_cancelled ~max_events {driver with events = Sel.Todo.add driver.events events}
