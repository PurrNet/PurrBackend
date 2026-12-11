# The backend's own Valkey: shared rate limits only (src/valkey/rate-limiter.ts). See fly.toml.
FROM valkey/valkey:8.1-alpine
COPY start.sh /usr/local/bin/start-valkey.sh
RUN sed -i 's/\r$//' /usr/local/bin/start-valkey.sh && chmod 755 /usr/local/bin/start-valkey.sh
USER valkey
CMD ["/usr/local/bin/start-valkey.sh"]
