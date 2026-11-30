FROM debian

# 构建环境带 tty 时，clickhouse 的 postinst（clickhouse install）会因为在 tty 上等密码输入而卡死构建，
# 它只在 stdout 是 tty 且 DEBIAN_FRONTEND 不是 noninteractive 时才去读密码，这里统一声明为非交互
ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && \
    apt-get install apt-utils -y && \
    apt-get upgrade -y && \
    apt-get install nginx -y && \
    apt-get install mariadb-server -y && \
    apt-get install redis-server -y && \
    apt-get install beanstalkd -y
RUN apt-get install php8.4-fpm -y && \
    apt-get install php8.4-pcov -y && \
    apt-get install php8.4-redis -y && \
    apt-get install php8.4-curl -y && \
    apt-get install php8.4-mysql -y && \
    apt-get install php8.4-mongodb -y && \
    apt-get install php8.4-xml -y && \
    apt-get install php8.4-mbstring -y && \
    apt-get install php8.4-yaml -y && \
    apt-get install php8.4-dev -y && \
    apt-get install php8.4-zip -y && \
    apt-get install php8.4-gd -y
RUN apt-get install phpunit -y && \
    apt-get install inotify-tools -y && \
    apt-get install wget -y && \
    apt-get install gnupg -y && \
    apt-get install zip -y && \
    apt-get install git -y && \
    apt-get install composer -y && \
    apt-get install vim -y && \
    apt-get install tmux -y && \
    apt-get install tmuxinator -y && \
    apt-get install supervisor -y
RUN apt-get install python3-pip -y && \
    apt-get install curl -y
# 前端测试的事中观测：Xvfb 承载有头 Chromium，x11vnc + noVNC 提供只读画面
RUN apt-get install xvfb -y && \
    apt-get install x11vnc -y && \
    apt-get install novnc -y && \
    apt-get install websockify -y

# clickhouse 需要先导入官方源与签名密钥（curl、gnupg 要到上面一层才装好）
RUN curl -fsSL 'https://packages.clickhouse.com/rpm/lts/repodata/repomd.xml.key' | gpg --dearmor -o /usr/share/keyrings/clickhouse-keyring.gpg && \
    echo "deb [signed-by=/usr/share/keyrings/clickhouse-keyring.gpg arch=$(dpkg --print-architecture)] https://packages.clickhouse.com/deb lts main" > /etc/apt/sources.list.d/clickhouse.list && \
    printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d && \
    chmod +x /usr/sbin/policy-rc.d && \
    apt-get update && \
    apt-get install clickhouse-server -y && \
    apt-get install clickhouse-client -y && \
    rm -f /usr/sbin/policy-rc.d

# 没有 systemd，用自己写的 init 脚本替换 deb 自带的（原因见脚本里的注释），配置一律用 config.d 覆盖
RUN mkdir -p /etc/clickhouse-server/config.d
COPY ./config/clickhouse_config.xml /etc/clickhouse-server/config.d/harness.xml
COPY ./config/clickhouse_init.sh /etc/init.d/clickhouse-server
RUN chmod +x /etc/init.d/clickhouse-server

# kafka 队列：与 clickhouse 一样属于可选组件——这里只装，默认不启动，启动命令加 --enable kafka 才起 broker。
# 三样东西：php-rdkafka 扩展（php-vibe-coding-frame 的 kafka 队列实现用的客户端，装了不影响不用它的项目）、
# broker 本体（官方 tar 包，KRaft 单机模式、不需要 zookeeper）与看消息用的 kcat；jre 是 broker 的运行环境，
# procps 是 kafka-server-stop.sh 找进程要用的。pecl 与编译工具链由上面的 php8.4-dev 带出来
ARG KAFKA_VERSION=4.1.2
ARG KAFKA_SCALA_VERSION=2.13
ARG RDKAFKA_VERSION=6.0.5
# pecl 的 REST 元数据接口在部分网络下不可用（报 Package rdkafka does not have REST info xml available），
# 直接下载固定版本的 tarball 安装，绕过包元数据查询。
RUN apt-get install -y librdkafka-dev default-jre-headless kcat procps && \
    curl -fsSL "https://pecl.php.net/get/rdkafka-${RDKAFKA_VERSION}.tgz" -o /tmp/rdkafka.tgz && \
    pecl install /tmp/rdkafka.tgz && \
    rm -f /tmp/rdkafka.tgz && \
    echo "extension=rdkafka.so" > /etc/php/8.4/mods-available/rdkafka.ini && \
    phpenmod -v 8.4 rdkafka && \
    curl -fsSL "https://mirrors.aliyun.com/apache/kafka/${KAFKA_VERSION}/kafka_${KAFKA_SCALA_VERSION}-${KAFKA_VERSION}.tgz" -o /tmp/kafka.tgz && \
    tar xzf /tmp/kafka.tgz -C /opt && \
    mv "/opt/kafka_${KAFKA_SCALA_VERSION}-${KAFKA_VERSION}" /opt/kafka && \
    rm /tmp/kafka.tgz && \
    for cmd in kafka-topics kafka-consumer-groups kafka-console-producer kafka-console-consumer kafka-configs kafka-get-offsets; do \
        printf '#!/bin/sh\nexec /opt/kafka/bin/%s.sh "$@"\n' "$cmd" > "/usr/local/bin/${cmd}"; \
        chmod +x "/usr/local/bin/${cmd}"; \
    done

# 单机开发环境的 broker 覆盖项追加在出厂 server.properties 之后（不整份替换，避免跟不上版本变化）
COPY ./config/kafka_server.properties /opt/kafka/config/harness.properties
RUN cat /opt/kafka/config/harness.properties >> /opt/kafka/config/server.properties

# deb 里没有 kafka 包，init 脚本自己写（KRaft 首次启动前要格式化元数据，见脚本里的注释）
COPY ./config/kafka_init.sh /etc/init.d/kafka
RUN chmod +x /etc/init.d/kafka

RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
RUN apt install -y nodejs

RUN npm install -g @anthropic-ai/claude-code@v2.1.217

# Playwright 前端测试栈：容器内 Chromium + trace/录像/截图 + V8 覆盖率。
# 浏览器随镜像安装，测试不依赖宿主机 Chrome；观测入口由 nginx 8080 提供。
COPY ./coverage/playwright/ /usr/local/share/harness/playwright/
RUN cd /usr/local/share/harness/playwright && \
    npm ci --no-audit --no-fund && \
    npx playwright install --with-deps chromium && \
    chmod +x live-view.sh

COPY ./shell/start.sh /bin/start
RUN chown root:root /bin/start && \
    chmod +x /bin/start

# PHP 覆盖率工具（黑盒 / 单测）：采集器 + 汇总/重置命令。
# 采集器由 start.sh 写入 PHP 的 auto_prepend_file，覆盖 FPM、CLI 与队列 worker。
RUN mkdir -p /usr/local/lib/harness/coverage /usr/local/share/harness/coverage/reports /var/log/harness-coverage/playwright/runs /var/log/harness-coverage/php-report /var/log/harness-coverage/rounds && \
    chmod 0777 /var/log/harness-coverage /var/log/harness-coverage/playwright /var/log/harness-coverage/playwright/runs /var/log/harness-coverage/php-report /var/log/harness-coverage/rounds
COPY ./shell/coverage_prepend.php ./shell/coverage_report.php /usr/local/lib/harness/coverage/
COPY --chmod=755 ./shell/coverage-report ./shell/coverage-reset ./shell/frontend-coverage-report \
     ./shell/playwright-run ./shell/round-report ./shell/round-status ./shell/coverage-trend \
     /usr/local/bin/

# 覆盖率指南、轮次注册、实时状态、趋势分析与全量报告
COPY ./coverage/README.md ./coverage/round-report.md \
     ./coverage/round-state.js ./coverage/round-status.js ./coverage/coverage-trend.js ./coverage/round-report.js \
     ./coverage/case-design.js ./coverage/checkpoints.js \
     /usr/local/share/harness/coverage/

# 通用综合测试平台骨架：目录结构、单轮编排与通用破坏性工具。
# 具体项目的测试用例、造数脚本与报告不随镜像发布，运行时放入 /var/www/test_usecase。
COPY ./test_usecase/ /var/www/test_usecase/
RUN chmod +x /var/www/test_usecase/run-all.sh && \
    mkdir -p /usr/local/share/harness/test_usecase && \
    cp /var/www/test_usecase/TEST_DESIGN.md /usr/local/share/harness/test_usecase/TEST_DESIGN.md
COPY ./config/coverage_reports.html /usr/local/share/harness/coverage/reports/index.html
COPY ./config/playwright_index.html /usr/local/share/harness/coverage/index.html

COPY ./config/bashrc /root/.bashrc
COPY ./config/append_system_prompt.md /root/.append_system_prompt.md
COPY ./config/tmux.conf /root/.tmux.conf

RUN mkdir -p /root/.tmuxinator
COPY ./config/tmuxinator_init.yml /root/.tmuxinator/init.yml

RUN git clone https://github.com/smarty-kiki/chrome_do_action.git /var/www/chrome_do_action
RUN cd /var/www/chrome_do_action/server && npm install && npm run build
RUN cd /var/www/chrome_do_action/cli && npm install && npm run build && npm link

RUN git clone https://github.com/smarty-kiki/chrome_call_your_claude_code /var/www/chrome_call_your_claude_code
RUN cd /var/www/chrome_call_your_claude_code/server && npm install

COPY ./config/nginx_harness.conf /etc/nginx/conf.d/harness.conf
COPY ./config/nginx_playwright.conf /etc/nginx/conf.d/harness_playwright.conf
COPY ./config/supervisor_playwright.conf /etc/supervisor/conf.d/playwright.conf
COPY ./config/mariadb_harness.cnf /etc/mysql/mariadb.conf.d/99-harness.cnf
COPY ./config/redis_harness.conf /tmp/redis_harness.conf

COPY ./shell/config_init.sh /tmp/config_init.sh
RUN /bin/bash /tmp/config_init.sh

ENV LC_ALL C.UTF-8

EXPOSE 80 3306 8080 8123 9092 12345 12346

CMD start
