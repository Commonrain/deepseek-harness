(** Immutable UTF-8 source text. Public coordinates count Unicode scalars from one. *)

type t = { path : string; text : string; lines : int array }

let of_text path text =
  let decoder = Uutf.decoder ~encoding:`UTF_8 (`String text) in
  let rec validate () =
    match Uutf.decode decoder with
    | `Uchar _ -> validate ()
    | `End -> ()
    | `Malformed _ -> Errors.raise_error "INVALID_UTF8" ("Invalid UTF-8 in " ^ path)
    | `Await -> assert false
  in
  validate ();
  let starts = ref [0] in
  String.iteri (fun i c -> if c = '\n' then starts := (i + 1) :: !starts) text;
  { path; text; lines = Array.of_list (List.rev !starts) }

let read path =
  let path = Unix.realpath path in
  let channel = open_in_bin path in
  let text = Fun.protect ~finally:(fun () -> close_in_noerr channel)
      (fun () -> really_input_string channel (in_channel_length channel)) in
  of_text path text

let line_end source line =
  let finish = if line + 1 < Array.length source.lines
    then source.lines.(line + 1) - 1 else String.length source.text in
  if finish > source.lines.(line) && source.text.[finish - 1] = '\r'
  then finish - 1 else finish

type cursor = In_line of int | Past_column of int | Past_line

let cursor source ~line ~column =
  if line < 1 || column < 1 then
    Errors.raise_error "INVALID_POSITION" "Line and column must identify a position in the file, starting from one.";
  if line > Array.length source.lines then Past_line
  else
    let start = source.lines.(line - 1) in
    let finish = line_end source (line - 1) in
    let decoder = Uutf.decoder ~encoding:`UTF_8
        (`String (String.sub source.text start (finish - start))) in
    let rec seek remaining =
      if remaining = 0 then In_line (start + Uutf.decoder_byte_count decoder)
      else match Uutf.decode decoder with
        | `Uchar _ -> seek (remaining - 1)
        | `End -> Past_column finish
        | `Malformed _ | `Await -> assert false
    in
    seek (column - 1)

let offset source ~line ~column =
  match cursor source ~line ~column with
  | In_line byte -> byte
  | Past_column _ -> Errors.raise_error "INVALID_POSITION" "Column is beyond the end of the requested line."
  | Past_line -> Errors.raise_error "INVALID_POSITION" "Line and column must identify a position in the file, starting from one."

let position source byte =
  let rec locate lo hi =
    if lo + 1 >= hi then lo
    else let mid = (lo + hi) / 2 in
      if source.lines.(mid) <= byte then locate mid hi else locate lo mid
  in
  let line = locate 0 (Array.length source.lines) in
  let decoder = Uutf.decoder ~encoding:`UTF_8
      (`String (String.sub source.text source.lines.(line) (byte - source.lines.(line)))) in
  let rec count n = match Uutf.decode decoder with
    | `Uchar _ -> count (n + 1)
    | `End -> n
    | `Malformed _ | `Await -> assert false
  in
  `Assoc ["line", `Int (line + 1); "column", `Int (count 1); "byte", `Int byte]

let range source start stop =
  `Assoc ["start", position source start; "end", position source stop]

let slice source start stop = String.sub source.text start (stop - start)

let version source = "md5:" ^ Digest.to_hex (Digest.string source.text)

(** Bind candidate execution to the source retained by an earlier trial. *)
let require_version source = function
  | Some expected when version source <> expected ->
      Errors.raise_error "SOURCE_CHANGED" "The source changed since the retained trial. Start a new trial at the current position."
  | _ -> ()

(** Coq may report an EOF error one byte beyond the input. *)
let bounded_range source first last =
  let length = String.length source.text in
  let first = max 0 (min length first) in
  let last = max first (min length last) in
  range source first last

let location source byte =
  let line = ref 0 in
  Array.iteri (fun index start -> if start <= byte then line := index) source.lines;
  Loc.create (Loc.InFile {dirpath = None; file = source.path}) (!line + 1) source.lines.(!line) byte byte
