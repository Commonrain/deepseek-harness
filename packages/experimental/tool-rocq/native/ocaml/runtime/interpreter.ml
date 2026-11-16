(** Sequential parsing and execution keep syntax-stage effects in source order. *)

module Stream = Gramlib.Stream

[%%if rocq = "8.18" || rocq = "8.19"]
let initialize source injections =
  let top = Coqargs.dirpath_of_top (Coqargs.TopPhysical source.Source.path) in
  Coqinit.start_library ~top injections;
  Vernacstate.freeze_full_state ()
let execute state ast = Vernacinterp.interp ~st:state ast
[%%elif rocq = "8.20"]
let initialize source injections =
  let top = Coqargs.dirpath_of_top (Coqargs.TopPhysical source.Source.path) in
  Coqinit.start_library ~intern:Vernacinterp.fs_intern ~top injections;
  Vernacstate.freeze_full_state ()
let execute state ast = Vernacinterp.interp ~intern:Vernacinterp.fs_intern ~st:state ast
[%%else]
let initialize source injections =
  let top = Coqinit.dirpath_of_top (Coqargs.TopPhysical source.Source.path) in
  Coqinit.start_library ~intern:Vernacinterp.fs_intern ~top injections;
  Vernacstate.freeze_full_state ()
let execute state ast = Vernacinterp.interp ~intern:Vernacinterp.fs_intern ~st:state ast
[%%endif]

[%%if rocq = "8.18" || rocq = "8.19" || rocq = "8.20"]
let make_parser source start =
  let stream = Stream.of_string source.Source.text in
  for _ = 1 to start do Stream.junk () stream done;
  stream, Pcoq.Parsable.make ~loc:(Source.location source start) stream
let next parser =
  Pcoq.Entry.parse (Pvernac.main_entry (Some (Synterp.get_default_proof_mode ()))) parser
[%%else]
let make_parser source start =
  let stream = Stream.of_string source.Source.text in
  for _ = 1 to start do Stream.junk () stream done;
  stream, Procq.Parsable.make ~loc:(Source.location source start) stream
let next parser =
  Procq.Entry.parse (Pvernac.main_entry (Some (Synterp.get_default_proof_mode ()))) parser
[%%endif]
