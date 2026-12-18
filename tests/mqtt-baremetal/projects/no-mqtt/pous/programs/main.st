PROGRAM main
  VAR
    tick : BOOL;
    count : DINT;
  END_VAR
  tick := NOT tick;
  IF tick THEN
    count := count + 1;
  END_IF;
END_PROGRAM
