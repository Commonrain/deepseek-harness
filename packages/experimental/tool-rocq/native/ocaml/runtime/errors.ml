(** Structured CLI failures shared by the native proof tools. *)

type t = { code : string; message : string; details : Yojson.Safe.t }

exception Error of t

let raise_error ?(details = `Null) code message =
  raise (Error { code; message; details })

let to_json { code; message; details } =
  `Assoc [ "code", `String code; "message", `String message; "details", details ]

let rocq_message error =
  let captured = Exninfo.capture error in
  Pp.string_of_ppcmds (CErrors.iprint_no_report captured)

(** Initialization, transport and interrupted-query failures share the one-shot response envelope. *)
let result ~file ~timed_out error =
  let failure, code = if timed_out then
    {code = "TIMEOUT"; message = "The query exceeded --timeout; no execution state is trusted."; details = `Null}, 124
  else match error with
    | Error failure -> failure, 2
    | Sys.Break -> {code = "CANCELLED"; message = "Query interrupted; no execution state is trusted."; details = `Null}, 130
    | Sys_error message -> {code = "FILE_ERROR"; message; details = `Null}, 2
    | Unix.Unix_error (error, operation, path) ->
        {code = "FILE_ERROR"; message = Printf.sprintf "%s: %s: %s" operation path (Unix.error_message error); details = `Null}, 2
    | error -> {code = "ROCQ_ERROR"; message = rocq_message error; details = `Null}, 1 in
  `Assoc ["schemaVersion", `Int 1; "status", `String "error"; "file", `String file;
          "state", `Null; "error", to_json failure], code
