Lemma pair_identity : forall P Q : Prop, P -> Q -> P /\ Q.
Proof.
  intros P Q HP HQ.
  split; assumption.
Qed.
