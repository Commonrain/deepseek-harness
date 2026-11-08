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
