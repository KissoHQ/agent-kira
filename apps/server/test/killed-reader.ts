// A reading process that the system stops before it gives the email, as when memory runs out.
process.once("message", () => {
  process.kill(process.pid, "SIGKILL");
});
