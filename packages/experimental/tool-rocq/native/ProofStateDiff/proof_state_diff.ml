(** One-shot native CLI: one file/position request produces one JSON result on stdout. *)

open Proof_runtime
open Proof_state_diff_core

let usage = "proof_state_diff --file FILE --line N --column N [--changes none|sentence|prefix] [--try-stdin] [-- COQ_ARGS...]"

let run () =
  let file = ref None and project_root = ref None and project_file = ref None in
  let line = ref 0 and column = ref 0 and changes = ref "none" in
  let no_project = ref false and timeout = ref 60. and max_events = ref 1_000_000 in
  let coq_args = ref [] and pretty = ref false and trial = ref false in
  let set reference value = reference := Some value in
  let specs = [
    "--file", Arg.String (set file), "FILE UTF-8 Coq/Rocq source file";
    "--line", Arg.Set_int line, "N One-based line";
    "--column", Arg.Set_int column, "N One-based Unicode scalar column";
    "--changes", Arg.Symbol (["none"; "sentence"; "prefix"], fun s -> changes := s), "MODE Change records to include";
    "--project-root", Arg.String (set project_root), "DIR Working directory for explicit Coq arguments";
    "--project-file", Arg.String (set project_file), "FILE Read this _CoqProject/_RocqProject";
    "--no-project", Arg.Set no_project, " Disable project-file discovery";
    "--timeout", Arg.Set_float timeout, "SECONDS Wall-clock budget (default 60)";
    "--max-events", Arg.Set_int max_events, "N VsRocq event budget per parse/execution (default 1000000)";
    "--try-stdin", Arg.Set trial, " Read a candidate from stdin; execute before the selected sentence without editing the file";
    "--pretty", Arg.Set pretty, " Indent JSON output";
    "--version", Arg.Unit (fun () ->
      Printf.printf "proof_state_diff 1 (Coq/Rocq %s; OCaml %s)\n" Build_info.rocq_version Build_info.ocaml_version;
      exit 0), " Print build toolchain";
    "--", Arg.Rest (fun s -> coq_args := s :: !coq_args), " Pass remaining arguments to Coq/Rocq";
  ] in
  Arg.parse_argv Sys.argv specs (fun value -> raise (Arg.Bad ("Unexpected argument: " ^ value))) usage;
  let file = match !file with
    | Some file -> file
    | None -> Errors.raise_error "INVALID_ARGUMENTS" "--file is required." in
  if !line < 1 || !column < 1 then
    Errors.raise_error "INVALID_ARGUMENTS" "--line and --column must be positive integers.";
  if not (Float.is_finite !timeout) || !timeout <= 0. || !max_events < 1 then
    Errors.raise_error "INVALID_ARGUMENTS" "--timeout and --max-events must be finite and positive.";
  if !no_project && !project_file <> None then
    Errors.raise_error "INVALID_ARGUMENTS" "--no-project cannot be combined with --project-file.";
  let output = Unix.out_channel_of_descr (Unix.dup Unix.stdout) in
  Unix.dup2 Unix.stderr Unix.stdout;
  let emitted = ref false in
  let emit result =
    let text = if !pretty then Yojson.Safe.pretty_to_string result else Yojson.Safe.to_string result in
    output_string output text;
    output_char output '\n';
    flush output;
    emitted := true in
  (* Coq's argument parser can exit directly rather than raise an exception. *)
  at_exit (fun () -> if not !emitted then begin
    ignore (Unix.setitimer Unix.ITIMER_REAL {Unix.it_interval = 0.; it_value = 0.});
    emit (`Assoc ["schemaVersion", `Int 1; "status", `String "error";
      "file", `String file; "state", `Null;
      "error", Errors.to_json {
        code = "ROCQ_TERMINATED";
        message = "Coq/Rocq exited before returning a result. Inspect stderr and check the project arguments.";
        details = `Null;
      }])
  end);
  let timed_out = ref false in
  let check_cancelled () = if !timed_out then
      Errors.raise_error "TIMEOUT" "The query exceeded --timeout; no execution state is trusted." in
  let previous_signal = Sys.signal Sys.sigalrm (Sys.Signal_handle (fun _ -> timed_out := true; raise Sys.Break)) in
  let previous_timer = Unix.getitimer Unix.ITIMER_REAL in
  let result, code = Fun.protect
    ~finally:(fun () ->
      ignore (Unix.setitimer Unix.ITIMER_REAL previous_timer);
      Sys.set_signal Sys.sigalrm previous_signal)
    (fun () ->
      try
        ignore (Unix.setitimer Unix.ITIMER_REAL {Unix.it_interval = 0.; it_value = !timeout});
        let source = Source.read file in
        let project = Project.resolve ~source ~root:!project_root ~project_file:!project_file
            ~no_project:!no_project ~arguments:(List.rev !coq_args) in
        let changes = match !changes with "sentence" -> Inspect.Sentence | "prefix" -> Inspect.Prefix | _ -> Inspect.None_ in
        let options = Inspect.{source; project; line = !line; column = !column;
          changes; max_events = !max_events; check_cancelled} in
        let result = if !trial then begin
          let buffer = Buffer.create 256 in
          (try while true do Buffer.add_channel buffer stdin 1 done with End_of_file -> ());
          let code = Buffer.contents buffer in
          if String.trim code = "" then Errors.raise_error "INVALID_ARGUMENTS" "The candidate must not be empty.";
          Trial.run options code
        end else Inspect.run options in
        check_cancelled ();
        result
      with error ->
        let failure, code = if !timed_out then
          Errors.{code = "TIMEOUT"; message = "The query exceeded --timeout; no execution state is trusted."; details = `Null}, 124
        else match error with
          | Errors.Error failure -> failure, 2
          | Sys.Break -> Errors.{code = "CANCELLED"; message = "Query interrupted; no execution state is trusted."; details = `Null}, 130
          | Sys_error message -> Errors.{code = "FILE_ERROR"; message; details = `Null}, 2
          | Unix.Unix_error (error, operation, path) ->
              Errors.{code = "FILE_ERROR"; message = Printf.sprintf "%s: %s: %s" operation path (Unix.error_message error); details = `Null}, 2
          | error -> Errors.{code = "ROCQ_ERROR"; message = Errors.rocq_message error; details = `Null}, 1 in
        `Assoc ["schemaVersion", `Int 1; "status", `String "error"; "file", `String file;
                "state", `Null; "error", Errors.to_json failure], code) in
  flush stdout;
  emit result;
  code

let () =
  try exit (run ()) with
  | Arg.Help message -> print_string message; exit 0
  | Arg.Bad message ->
      Yojson.Safe.to_channel stdout (`Assoc ["schemaVersion", `Int 1; "status", `String "error"; "state", `Null;
        "error", Errors.to_json {code = "INVALID_ARGUMENTS"; message; details = `Null}]);
      print_newline (); exit 2
  | Errors.Error failure ->
      Yojson.Safe.to_channel stdout (`Assoc ["schemaVersion", `Int 1; "status", `String "error";
        "state", `Null; "error", Errors.to_json failure]);
      print_newline (); exit 2
