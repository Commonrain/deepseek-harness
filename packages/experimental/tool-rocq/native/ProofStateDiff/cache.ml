(** A read-only prefix parent forks one disposable process for each bounded candidate request. *)
open Proof_runtime

let read_request ~max_bytes input =
  let buffer = Buffer.create 256 in
  let rec read () =
    match input_char input with
    | '\n' -> Some (Buffer.contents buffer)
    | character ->
        if Buffer.length buffer >= max_bytes then
          Errors.raise_error "INPUT_LIMIT" "The cache request exceeds --max-frame-bytes.";
        Buffer.add_char buffer character; read ()
    | exception End_of_file ->
        if Buffer.length buffer = 0 then None else
          Errors.raise_error "CACHE_PROTOCOL" "The cache request ended before its newline." in
  match read () with
  | None -> None
  | Some text ->
      let code, version = try
          let open Yojson.Safe.Util in
          let request = Yojson.Safe.from_string text in
          member "code" request |> to_string, member "sourceVersion" request |> to_option to_string
        with Yojson.Json_error _ | Yojson.Safe.Util.Type_error _ ->
          Errors.raise_error "CACHE_PROTOCOL" "A cache request must be a JSON object containing code." in
      if String.trim code = "" then Errors.raise_error "INVALID_ARGUMENTS" "The candidate must not be empty.";
      Some (code, version)

let envelope (result, code) = `Assoc ["exitCode", `Int code; "result", result]

let annotate status = function
  | `Assoc fields -> `Assoc (("cache", `String status) :: fields)
  | value -> value

let worker ~options ~timeout ~max_bytes ~valid ~emit ~timed_out ?progress () =
  let source = options.Inspect.source in
  let file = source.Source.path in
  let arm () =
    timed_out := false;
    ignore (Unix.setitimer Unix.ITIMER_REAL {Unix.it_interval = 0.; it_value = timeout}) in
  let disarm () = ignore (Unix.setitimer Unix.ITIMER_REAL {Unix.it_interval = 0.; it_value = 0.}) in
  emit (`Assoc ["schemaVersion", `Int 1; "operation", `String "cache-ready"; "sourceVersionGuard", `Bool true]);
  let answer_error error = emit (envelope (Errors.result ~file ~timed_out:!timed_out error)) in
  try
    match read_request ~max_bytes stdin with
    | None -> ()
    | Some (first, version) ->
        arm ();
        Source.require_version source version;
        let checkpoint ~reusable ~started ~prefix_done:_ complete first =
          disarm ();
          (* Unresolved dependencies disable reuse; the current request still executes once. *)
          let unchanged = try Some (Cache_dependencies.capture ()) with
            | Not_found | Unix.Unix_error _ | Sys_error _ | Findlib.No_such_package _ -> None in
          let reusable = reusable && unchanged <> None in
          let execute ~started ~prefix_done status code =
            flush_all ();
            match Unix.fork () with
            | 0 ->
                Sys.set_signal Sys.sigterm Sys.Signal_default;
                let input = Unix.openfile "/dev/null" [Unix.O_RDONLY] 0 in
                Unix.dup2 input Unix.stdin;
                Unix.close input;
                at_exit (fun () -> emit (envelope (Errors.result ~file ~timed_out:false
                  (Errors.Error {code = "CACHE_CHILD"; message = "The prover exited before completing the candidate."; details = `Null}))));
                arm ();
                let result, exit_code = try complete ~started ~prefix_done code with
                  | error -> Errors.result ~file ~timed_out:!timed_out error in
                disarm ();
                emit (envelope (annotate status result, exit_code));
                Unix._exit 0
            | pid ->
                let rec wait () = try snd (Unix.waitpid [] pid) with
                  | Unix.Unix_error (Unix.EINTR, _, _) -> wait () in
                match wait () with
                | Unix.WEXITED 0 -> ()
                | _ -> Errors.raise_error "CACHE_CHILD" "The trial process exited without a trusted result." in
          if not (valid ()) then Errors.raise_error "CACHE_STALE" "The source or project changed while preparing the prefix.";
          execute ~started ~prefix_done:(Unix.gettimeofday ()) (if reusable then "miss" else "bypass") first;
          if reusable then begin
            let rec next () =
              match read_request ~max_bytes stdin with
              | None -> ()
              | Some (code, version) ->
                  let started = Unix.gettimeofday () in
                  arm ();
                  let current = valid () && (Option.get unchanged) () in
                  disarm ();
                  if current then begin
                    Source.require_version source version;
                    execute ~started ~prefix_done:(Unix.gettimeofday ()) "hit" code;
                    next ()
                  end else
                    Errors.raise_error "CACHE_STALE" "The source, project configuration or loaded dependencies changed; rebuild the prefix before retrying." in
            next ()
          end;
          `Null, 0 in
        ignore (Trial.run ~checkpoint ?progress options first)
  with error -> disarm (); answer_error error
