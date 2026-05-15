FROM node:20
# Install python and yt-dlp
RUN apt-get update && apt-get install -y python3 curl
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
EXPOSE 7860
ENV PORT=7860
CMD ["node", "server.js"]
# ... (rest of your Dockerfile from before)

# Give the script permission to run
RUN chmod +x start.sh

# The command to start the app
CMD ["./start.sh"]