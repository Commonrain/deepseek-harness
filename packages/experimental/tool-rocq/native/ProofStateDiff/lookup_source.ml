(** Locate declarations and their source extents without executing project files. *)

open Proof_runtime
module Option = Stdlib.Option

type range = int * int
type declaration = {
  name : string; kind : string; statement : range; body : range option;
  body_kind : string option;
}
type file = { source : Source.t; library : string option; compiled : string option }
type entry = { file : file; declaration : declaration; matched_artifact : bool }

let under root path =
  path = root || String.starts_with ~prefix:(Filename.concat root "") path

let mapped_roots project =
  let rec read = function
    | ("-Q" | "-R") :: dir :: _logical :: rest ->
        let roots = read rest in
        let path = if Filename.is_relative dir then Filename.concat project.Project.root dir else dir in
        (try Unix.realpath path :: roots with Unix.Unix_error _ | Sys_error _ -> roots)
    | _ :: rest -> read rest
    | [] -> [] in
  project.Project.root :: read project.arguments

let bounded_file ~roots ~max_bytes path =
  try
    let path = Unix.realpath path in
    let stats = Unix.stat path in
    if not (List.exists (fun root -> under root path) roots)
       || stats.Unix.st_kind <> Unix.S_REG || stats.st_size > max_bytes then None
    else
      let channel = open_in_bin path in
      Fun.protect ~finally:(fun () -> close_in_noerr channel) (fun () ->
        let length = in_channel_length channel in
        if length > max_bytes then None
        else Some (path, really_input_string channel length))
  with Unix.Unix_error _ | Sys_error _ | End_of_file -> None

let module_prefix name module_ =
  name = module_ || String.starts_with ~prefix:(module_ ^ ".") name

let compiler_file = Lookup_env.compiled_library

let entry_file ~roots ~max_bytes ~library ?compiled path =
  match bounded_file ~roots ~max_bytes path with
  | None -> None
  | Some (path, content) ->
      (try Some {source = Source.of_text path content; library; compiled}
       with Errors.Error {code = "INVALID_UTF8"; _} -> None)

let loaded_file ~roots ~max_bytes library =
  match compiler_file library with
  | None -> None
  | Some compiled ->
      let registered = Filename.dirname compiled in
      let roots = match Unix.realpath registered with
        | path -> path :: roots
        | exception (Unix.Unix_error _ | Sys_error _) -> roots in
      entry_file ~roots ~max_bytes ~library:(Some (Names.DirPath.to_string library))
        ~compiled (Filename.remove_extension compiled ^ ".v")

let lexer () =
  List.fold_left CLexer.add_keyword (Lookup_env.keyword_state ())
    [ "."; ".."; ":="; ":"; "#["; "("; ")"; "["; "]"; "{"; "}" ]

let declaration_kinds = ["Lemma"; "Theorem"; "Fact"; "Remark"; "Corollary"; "Proposition"; "Property";
                         "Example"; "Definition"; "Let"; "Fixpoint"; "CoFixpoint"; "Inductive";
                         "CoInductive"; "Variant"; "Record"; "Structure"; "Class"; "Instance";
                         "Axiom"; "Parameter"; "Ltac"; "Ltac2"; "Equations"]
let proof_kinds = ["Lemma"; "Theorem"; "Fact"; "Remark"; "Corollary"; "Proposition"; "Property"; "Example"]
let modifiers = ["Local"; "Global"; "Export"; "Polymorphic"; "Monomorphic"; "Program"; "Private"; "Cumulative"; "NonCumulative"]

let rec strip_attributes depth = function
  | [] -> []
  | ("[" | "#[") :: rest -> strip_attributes (depth + 1) rest
  | "]" :: rest when depth = 1 -> rest
  | "]" :: rest -> strip_attributes (depth - 1) rest
  | _ :: rest -> strip_attributes depth rest

let head tokens =
  let rec skip = function
    | "#[" :: rest -> skip (strip_attributes 1 rest)
    | first :: rest when List.mem first modifiers || first = "}" -> skip rest
    | rest -> rest in
  skip tokens

let find_assignment tokens =
  let rec find depth bindings = function
    | [] -> None
    | (":=", first) :: _ when depth = 0 && bindings = 0 -> Some first
    | ("let", _) :: rest when depth = 0 -> find depth (bindings + 1) rest
    | ("in", _) :: rest when depth = 0 -> find depth (max 0 (bindings - 1)) rest
    | (("(" | "{" | "[" | "#["), _) :: rest -> find (depth + 1) bindings rest
    | ((")" | "}" | "]"), _) :: rest -> find (max 0 (depth - 1)) bindings rest
    | _ :: rest -> find depth bindings rest in
  find 0 0 tokens

let record_fields assignment tokens =
  let rec split depth first fields = function
    | [] -> List.rev fields
    | ((";" | "}") as delimiter, stop) :: rest when depth = 0 ->
        let fields = (List.rev first, stop) :: fields in
        if delimiter = "}" then List.rev fields else split depth [] fields rest
    | (("(" | "[" | "{" | "#["), _) as token :: rest -> split (depth + 1) (token :: first) fields rest
    | ((")" | "]" | "}"), _) as token :: rest -> split (max 0 (depth - 1)) (token :: first) fields rest
    | token :: rest -> split depth (token :: first) fields rest in
  let rec seek = function
    | [] -> []
    | ("{", byte) :: rest when byte > assignment -> split 0 [] [] rest
    | _ :: rest -> seek rest in
  seek tokens

let declarations ~check_cancelled file =
  let source = file.source in
  let keywords = lexer () in
  let stream = CLexer.Lexer.tok_func (Gramlib.Stream.of_string source.text) in
  let sections = ref [] and pending = ref None and found = ref [] in
  let complete = ref true in
  let qualify name =
    String.concat "." (Option.to_list file.library @
      List.filter_map (fun (name, kind) -> if kind <> "section" then Some name else None) (List.rev !sections) @ [name]) in
  let add value = found := value :: !found in
  let command first finish tokens =
    let words = List.map fst tokens in
    match !pending, head words with
    | Some (declaration, kind), ("Qed" | "Defined" | "Admitted" | "Save") :: _ ->
        pending := None;
        add {declaration with body = Some (snd declaration.statement, finish); body_kind = Some kind}
    | Some _, "Abort" :: _ ->
        pending := None
    | Some _, _ -> ()
    | None, "Module" :: "Type" :: name :: _ when find_assignment tokens = None ->
        sections := (name, "module-type") :: !sections
    | None, "Module" :: ("Import" | "Export") :: name :: _ when find_assignment tokens = None ->
        sections := (name, "module") :: !sections
    | None, "Module" :: name :: _ when CLexer.is_ident name && find_assignment tokens = None ->
        sections := (name, "module") :: !sections
    | None, "Section" :: name :: _ -> sections := (name, "section") :: !sections
    | None, "End" :: name :: _ ->
        (match !sections with (last, _) :: rest when last = name -> sections := rest | _ -> ())
    | None, "Obligation" :: number :: "of" :: owner :: _ when CLexer.is_ident owner && int_of_string_opt number <> None ->
        let declaration = {name = qualify (owner ^ "_obligation_" ^ number); kind = "Obligation";
                           statement = first, finish; body = None; body_kind = None} in
        pending := Some (declaration, "proof")
    | None, "Tactic" :: "Notation" :: label :: _ when String.length label > 2 && label.[0] = '"' ->
        let name = String.sub label 1 (String.length label - 2) in
        if CLexer.is_ident name then
          Option.iter (fun start -> add {name = qualify name; kind = "Tactic Notation"; statement = first, start;
            body = Some (start, finish); body_kind = Some "definition"}) (find_assignment tokens)
    | None, kind :: name :: rest when List.mem kind declaration_kinds ->
        let name = match kind, name, rest with "Ltac2", ("Type" | "mutable"), name :: _ -> name | _ -> name in
        if CLexer.is_ident name then begin
          let assignment = find_assignment tokens in
          let body_kind = if List.mem kind proof_kinds then "proof" else "definition" in
          let declaration = {name = qualify name; kind; statement = (first, Option.value ~default:finish assignment);
                             body = Option.map (fun start -> start, finish) assignment;
                             body_kind = Option.map (fun _ -> body_kind) assignment} in
          if assignment = None && (List.mem kind proof_kinds || List.mem kind ["Definition"; "Let"; "Instance"; "Example"])
             && not (List.exists (fun (_, kind) -> kind = "module-type") !sections) then
            pending := Some (declaration, body_kind)
          else add declaration;
          if List.mem kind ["Class"; "Record"; "Structure"] then
            Option.iter (fun assignment ->
              record_fields assignment tokens |> List.iter (function
                | (field, start) :: ((":" | ":="), _) :: _ as words, stop when CLexer.is_ident field ->
                    let body = find_assignment words in
                    add {name = qualify field; kind = "Field"; statement = start, Option.value ~default:stop body;
                         body = Option.map (fun start -> start, stop) body;
                         body_kind = Option.map (fun _ -> "definition") body}
                | _ -> ())) assignment
        end
    | _ -> () in
  let rec scan first reversed =
    check_cancelled ();
    match Gramlib.LStream.next keywords stream with
    | Tok.EOI -> ()
    | token ->
        let start, finish = Loc.unloc (Gramlib.LStream.current_loc stream) in
        let first = Option.value ~default:start first in
        (match token with
         | Tok.KEYWORD "." -> command first finish (List.rev reversed); scan None []
         | _ -> scan (Some first) ((Source.slice source start finish, start) :: reversed))
    | exception error when CErrors.noncritical error -> complete := false in
  scan None [];
  Option.iter (fun (declaration, _) -> add declaration) !pending;
  List.rev !found, !complete

let glob_names ~roots ~max_bytes file =
  match file.compiled, file.library with
  | Some compiled, Some module_name when Sys.file_exists compiled ->
      let glob = Filename.remove_extension compiled ^ ".glob" in
      (match bounded_file ~roots:(Filename.dirname file.source.path :: roots) ~max_bytes glob with
       | Some (_, content) ->
           (match String.split_on_char '\n' content with
            | digest :: module_header :: rows
              when digest = "DIGEST " ^ Digest.to_hex (Digest.string file.source.text) && module_header = "F" ^ module_name ->
                List.filter_map (fun row ->
                  match String.split_on_char ' ' row with
                  | kind :: location :: namespace :: name :: _ when kind <> "binder" && kind <> ""
                      && Char.lowercase_ascii kind.[0] = kind.[0] && String.contains location ':' ->
                      let prefix = if namespace = "<>" then module_name else module_name ^ "." ^ namespace in
                      Some (prefix ^ "." ^ name)
                  | _ -> None) rows
            | _ -> [])
       | None -> [])
  | _ -> []

let mapped_files ~roots ~max_files ~module_ =
  let seen = Hashtbl.create max_files in
  let paths = List.filter (fun binding ->
    let dir = Loadpath.physical binding in
    let name = Names.DirPath.to_string (Loadpath.logical binding) in
    let in_scope = match module_ with
      | None -> true
      | Some requested -> module_prefix name requested || module_prefix requested name in
    in_scope && List.exists (fun root -> under root dir) roots) (Loadpath.get_load_paths ()) in
  let remaining = ref max_files and limited = ref false in
  let selections = List.fold_left (fun acc binding ->
    let directory = Loadpath.physical binding in
    let logical = Loadpath.logical binding in
    if !remaining = 0 then (limited := true; acc) else
    let names = try Sys.readdir directory with Sys_error _ -> [||] in
    Array.sort String.compare names;
    Array.fold_left (fun acc name ->
      if not (Filename.check_suffix name ".v") then acc else
      let stem = Filename.remove_extension name in
      let path = Filename.concat directory name in
      if not (CLexer.is_ident stem) then acc else
      let library = Names.DirPath.make (Names.Id.of_string stem :: Names.DirPath.repr logical) in
      let module_name = Names.DirPath.to_string library in
      let in_scope = match module_ with
        | None -> true
        | Some requested -> module_prefix module_name requested || module_prefix requested module_name in
      if not in_scope || Hashtbl.mem seen (path, module_name) then acc
      else if !remaining = 0 then (limited := true; acc)
      else begin
        decr remaining;
        Hashtbl.add seen (path, module_name) ();
        (path, module_name, compiler_file library) :: acc
      end) acc names) [] paths in
  List.rev selections, !limited
