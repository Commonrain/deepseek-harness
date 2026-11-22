(** Name and type queries over the prover state at the selected source position. *)

open Names

type declaration = {
  name : string;
  reference : string;
  signature : string;
  arguments : string;
  library : DirPath.t option;
}

let text = Pp.string_of_ppcmds

let qualid value =
  let parts = String.split_on_char '.' value in
  if not (List.for_all CLexer.is_ident parts) then
    Errors.raise_error "INVALID_LOOKUP" ("Expected a Rocq identifier: " ^ value);
  Libnames.qualid_of_string value

let rec library_of_module = function
  | ModPath.MPfile path -> Some path
  | ModPath.MPdot (prefix, _) -> library_of_module prefix
  | ModPath.MPbound _ -> None

let library_of_reference = function
  | GlobRef.ConstRef reference -> library_of_module (Constant.modpath reference)
  | GlobRef.IndRef (reference, _) | GlobRef.ConstructRef ((reference, _), _) ->
      library_of_module (MutInd.modpath reference)
  | GlobRef.VarRef _ -> None

let describe env sigma reference typ =
  let name = Libnames.string_of_path (Nametab.path_of_global reference) in
  let locals = List.fold_left (fun names decl ->
    Id.Set.add (Context.Named.Declaration.get_id decl) names) Id.Set.empty (Environ.named_context env) in
  let reference_name = text (Printer.pr_global_env locals reference) in
  let selected = Impargs.(implicits_of_global reference |> select_stronger_impargs) in
  let implicit = List.map Impargs.binding_kind_of_status selected in
  let arguments = List.filter Impargs.is_status_implicit selected
    |> List.map (fun argument ->
      Id.to_string (Impargs.name_of_implicit argument) ^
      if Impargs.maximal_insertion_of argument then " (maximally inserted)" else "") in
  {
    name; reference = reference_name;
    signature = text (Printer.pr_ltype_env env sigma ~impargs:implicit typ);
    arguments = (match arguments with [] -> "" | _ -> "Implicit arguments: " ^ String.concat ", " arguments);
    library = library_of_reference reference;
  }

let has_module declaration prefix =
  String.starts_with ~prefix:(prefix ^ ".") declaration

let exact env sigma ~within name =
  let identifier = qualid name in
  let primary = try Some (Nametab.locate identifier) with Not_found -> None in
  let references = Nametab.locate_all identifier in
  let references = match primary with
    | Some reference -> reference :: List.filter (fun other -> Nametab.path_of_global reference <> Nametab.path_of_global other) references
    | None -> references in
  List.filter_map (fun reference ->
    let full_name = Libnames.string_of_path (Nametab.path_of_global reference) in
    if not (within full_name) then None else
      let typ, _ = Typeops.type_of_global_in_context env reference in
      Some (describe env sigma reference typ)) references

[%%if rocq = "8.18" || rocq = "8.19"]
let keyword_state = Pcoq.get_keyword_state
let parse_search state value =
  let parser = Pcoq.Parsable.make (Gramlib.Stream.of_string value) in
  Vernacstate.Parser.parse state.Vernacstate.synterp.parsing
    (Pcoq.eoi_entry G_vernac.search_queries) parser
let adapt_display display reference kind env typ = display reference kind env (Evd.from_env env) typ
let unrestricted = [], true
[%%elif rocq = "8.20"]
let keyword_state = Pcoq.get_keyword_state
let parse_search _ value =
  let parser = Pcoq.Parsable.make (Gramlib.Stream.of_string value) in
  Pcoq.Entry.parse (Pcoq.eoi_entry G_vernac.search_queries) parser
let adapt_display display = display
let unrestricted = Vernacexpr.SearchOutside []
[%%else]
let keyword_state = Procq.get_keyword_state
let parse_search _ value =
  let parser = Procq.Parsable.make (Gramlib.Stream.of_string value) in
  Procq.Entry.parse (Procq.eoi_entry G_vernac.search_queries) parser
let adapt_display display = display
let unrestricted = Vernacexpr.SearchOutside []
[%%endif]

let compiled_library library =
  try Some (Cache_dependencies.library_path library)
  with Not_found | CErrors.UserError _ -> None

let search state env sigma ~within ~patterns ~goal ~limit =
  let requests = List.concat_map (fun pattern ->
    let requests, restrictions = parse_search state pattern in
    (match restrictions with
     | Vernacexpr.SearchOutside [] -> ()
     | _ -> Errors.raise_error "INVALID_LOOKUP" "Pass module restrictions in the module field.");
    List.map (ComSearch.interp_search_request env sigma) requests) patterns in
  let requests = match goal with
    | None -> requests
    | Some goal ->
        let typ = Evd.(evar_concl (find_undefined sigma goal)) in
        let rec generalize () = function
          | Pattern.PVar _ | Pattern.PRef (GlobRef.VarRef _) | Pattern.PEvar _ -> Pattern.PMeta None
          | pattern -> Patternops.map_pattern_with_binders (fun _ () -> ()) generalize () pattern in
        let pattern = generalize () (Patternops.pattern_of_constr env sigma typ) in
        (true, Search.GlobSearchLiteral (Search.GlobSearchSubPattern (Vernacexpr.InConcl, false, pattern))) :: requests in
  let remaining = ref limit in
  let result = ref [] and seen = ref GlobRef.Set.empty in
  let display reference _kind env sigma typ =
    let full_name = Libnames.string_of_path (Nametab.path_of_global reference) in
    if within full_name && not (GlobRef.Set.mem reference !seen) then begin
      if !remaining = 0 then raise Exit;
      decr remaining;
      seen := GlobRef.Set.add reference !seen;
      result := describe env sigma reference typ :: !result
    end in
  let filter = Search.GlobSearchLiteral (Search.GlobSearchFilter (fun reference ->
    within (Libnames.string_of_path (Nametab.path_of_global reference)))) in
  let more =
    try Search.search env sigma ((true, filter) :: requests) unrestricted
      |> Search.prioritize_search |> fun search -> search (adapt_display display); false
    with Exit -> true in
  List.rev !result, more
