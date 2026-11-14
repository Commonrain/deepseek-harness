Lemma shelf_example : True /\ True.
Proof.
  split.
  shelve.
  exact I.
  Unshelve.
  exact I.
Qed.
