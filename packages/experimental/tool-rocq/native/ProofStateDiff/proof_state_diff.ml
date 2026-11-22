(** Native CLI for one-shot queries and bounded cached trial workers. *)

open Proof_runtime
open Proof_state_diff_core

let usage = "proof_state_diff --file FILE --line N --column N [--changes none|sentence|prefix] [--try-stdin] [-- COQ_ARGS...]"

let run () =
  let file = ref None and project_root = ref None and project_file = ref None in
  let line = ref 0 and column = ref 0 and changes = ref "none" in
  let no_project = ref false and timeout = ref 60. and max_events = ref 1_000_000 in
  let expected_version = ref None in
  let coq_args = ref [] and pretty = ref false and trial = ref false and lookup = ref false in
  let cache_worker = ref false and max_frame_bytes = ref 16_000_000 in
  let trial_progress_bytes = ref None in
  let lookup_files = ref 512 and lookup_bytes = ref 2_000_000 and lookup_results = ref 12 in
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
    "--trial-progress-bytes", Arg.Int (set trial_progress_bytes), "N Emit compact trial progress frames up to N bytes";
    "--lookup-stdin", Arg.Set lookup, " Read a JSON declaration query from stdin";
    "--lookup-max-files", Arg.Set_int lookup_files, "N Maximum project source files examined";
    "--lookup-max-file-bytes", Arg.Set_int lookup_bytes, "N Maximum size of each source or index file";
    "--lookup-max-results", Arg.Set_int lookup_results, "N Maximum declarations returned";
    "--expect-source-version", Arg.String (set expected_version), "VERSION Require this source version for a one-shot trial";
    "--cache-worker", Arg.Set cache_worker, " Serve JSON-line trials using a reusable prefix and isolated child processes";
    "--max-frame-bytes", Arg.Set_int max_frame_bytes, "N Maximum cache input frame bytes";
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
  if !lookup && (!trial || !cache_worker || !lookup_files < 1 || !lookup_bytes < 1 || !lookup_results < 1 || !max_frame_bytes < 1) then
    Errors.raise_error "INVALID_ARGUMENTS" "--lookup-stdin requires positive lookup limits and a one-shot lookup.";
  if !cache_worker && (!pretty || not !trial || !max_frame_bytes < 1) then
    Errors.raise_error "INVALID_ARGUMENTS" "--cache-worker requires --try-stdin, a positive frame limit and compact JSON.";
  Option.iter (fun bytes -> if bytes < 256 || !pretty || not !trial then
    Errors.raise_error "INVALID_ARGUMENTS" "--trial-progress-bytes requires --try-stdin, compact JSON and at least 256 bytes.") !trial_progress_bytes;
  if !expected_version <> None && (not !trial || !cache_worker) then
    Errors.raise_error "INVALID_ARGUMENTS" "--expect-source-version requires a one-shot trial.";
  if !no_project && !project_file <> None then
    Errors.raise_error "INVALID_ARGUMENTS" "--no-project cannot be combined with --project-file.";
  let output = Unix.out_channel_of_descr (Unix.dup Unix.stdout) in
  Unix.dup2 Unix.stderr Unix.stdout;
  let emitted = ref false in
  let write_frame text =
    output_string output text;
    output_char output '\n';
    flush output in
  let emit result =
    write_frame (if !pretty then Yojson.Safe.pretty_to_string result else Yojson.Safe.to_string result);
    emitted := true in
  let progress = Option.map (fun limit frame ->
    let fields = Yojson.Safe.Util.to_assoc frame in
    let replace key fields = List.map (fun (name, value) -> name, if name = key then `Null else value) fields in
    let text = Yojson.Safe.to_string frame in
    if String.length text <= limit then write_frame text else
      let trimmed = Yojson.Safe.to_string (`Assoc (replace "state" fields)) in
      if String.length trimmed <= limit then write_frame trimmed else
        let position = Yojson.Safe.to_string (`Assoc (replace "text" (replace "state" fields))) in
        if String.length position <= limit then write_frame position) !trial_progress_bytes in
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
        if not !cache_worker then
          ignore (Unix.setitimer Unix.ITIMER_REAL {Unix.it_interval = 0.; it_value = !timeout});
        if not !cache_worker then Option.iter (fun report -> report (`Assoc ["schemaVersion", `Int 1;
          "operation", `String "trial-progress"; "event", `String "phase"; "phase", `String "setup"])) progress;
        if !lookup && (Unix.stat file).Unix.st_size > !lookup_bytes then
          Errors.raise_error "INPUT_LIMIT" "The lookup context file exceeds the configured file size limit.";
        let source = Source.read file in
        Source.require_version source !expected_version;
        project_root := Option.map Unix.realpath !project_root;
        project_file := Option.map Unix.realpath !project_file;
        let project = Project.resolve ~source ~root:!project_root ~project_file:!project_file
            ~no_project:!no_project ~arguments:(List.rev !coq_args) in
        let changes = match !changes with "sentence" -> Inspect.Sentence | "prefix" -> Inspect.Prefix | _ -> Inspect.None_ in
        let options = Inspect.{source; project; line = !line; column = !column;
          changes; max_events = !max_events; check_cancelled} in
        let result = if !cache_worker then begin
          let valid () =
            try Source.version (Source.read source.path) = Source.version source &&
              Project.resolve ~source ~root:!project_root ~project_file:!project_file
                ~no_project:!no_project ~arguments:(List.rev !coq_args) = project &&
              (match project.file with None -> true | Some path ->
                (* Project options alone omit comments and other dependency declarations. *)
                Sys.file_exists path)
            with Sys_error _ | Unix.Unix_error _ | Errors.Error _ -> false in
          let project_version = Option.map (fun path -> Digest.file path) project.file in
          let valid () = valid () && (try Option.map Digest.file project.file = project_version with Sys_error _ -> false) in
          Cache.worker ~options ~timeout:!timeout ~max_bytes:!max_frame_bytes ~valid ~emit ~timed_out ?progress ();
          `Null, 0
        end else if !trial || !lookup then begin
          let buffer = Buffer.create 256 in
          (try while true do
            let next = input_char stdin in
            if !lookup && Buffer.length buffer >= !max_frame_bytes then
              Errors.raise_error "INPUT_LIMIT" "The lookup request exceeds --max-frame-bytes.";
            Buffer.add_char buffer next
          done with End_of_file -> ());
          let code = Buffer.contents buffer in
          if !lookup then
            Lookup.run options {files = !lookup_files; file_bytes = !lookup_bytes; results = !lookup_results} code
          else begin
            if String.trim code = "" then Errors.raise_error "INVALID_ARGUMENTS" "The candidate must not be empty.";
            Trial.run ?progress options code
          end
        end else Inspect.run options in
        if not !cache_worker then check_cancelled ();
        result
      with error ->
        Errors.result ~file ~timed_out:!timed_out error) in
  flush stdout;
  if not !cache_worker || result <> `Null then emit result;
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
